/**
 * *(M7, auth: password, spec §13.3 Password sign-in)* The sign-in page at `/_/signin?return=<path>`: login and
 * password, **Sign in** → `POST /_/auth/password`; then where the gateway says (a same-site path only). Errors:
 * 401 "Wrong login or password", 429 / 503 with when to try again, 503 `cloud-acl-invalid` with the gateway's hint.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PasswordSignInResponse } from '../shared/cloudApi';
import { DOWNLOADS_BLOCK_ID, DOWNLOADS_TEXT } from '../shared/desktop';
import { CloudApiError } from './api';
import { DashboardApp } from './App';
import { DASH_LABELS } from './labels';
import { SIGN_IN_TEXT } from './SignInPage';
import { makeFakeCloud, makeTestEnv, type FakeCloud } from './test/fakeCloud';

function renderSignIn(fake: FakeCloud, search = '?return=%2Falice%2Fmy-synth%2F') {
  const env = makeTestEnv(fake, { location: { pathname: '/_/signin', search, host: 'halugraph.com' } });
  render(<DashboardApp env={env} theme="dark" />);
  return env;
}

const loginBox = () => screen.getByRole('textbox', { name: DASH_LABELS.login });
const passwordBox = () => screen.getByLabelText(DASH_LABELS.password) as HTMLInputElement;
const signInButton = () => screen.getByRole('button', { name: DASH_LABELS.signIn });

describe('SignInPage', () => {
  it('shows Login, Password and Sign in (autocomplete for password managers); calls nothing until submitted', () => {
    const fake = makeFakeCloud();
    renderSignIn(fake);
    expect(screen.getByRole('heading', { name: SIGN_IN_TEXT.title })).toBeInTheDocument();
    expect(loginBox()).toHaveAttribute('autocomplete', 'username');
    expect(passwordBox()).toHaveAttribute('type', 'password');
    expect(passwordBox()).toHaveAttribute('autocomplete', 'current-password');
    expect(signInButton()).toBeDisabled();
    expect(screen.queryByRole('button', { name: DASH_LABELS.signOut })).toBeNull();
    expect(document.title).toBe('Sign in — halugraph');
    for (const m of Object.values(fake.api)) expect(m).not.toHaveBeenCalled();
  });

  it('names the only host that asks for the password (spec §13.13: published sites live on another domain)', () => {
    const fake = makeFakeCloud();
    const env = makeTestEnv(fake, { location: { pathname: '/_/signin', search: '', host: 'HLG.localhost:4321' } });
    render(<DashboardApp env={env} theme="dark" />);
    expect(screen.getByText('halugraph asks for your password only on hlg.localhost:4321.')).toBeInTheDocument();
    expect(SIGN_IN_TEXT.onlyHere('halugraph.com')).toBe('halugraph asks for your password only on halugraph.com.');
  });

  it('signs in: the login (trimmed), the password as typed and the return; then goes where the gateway says', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), '  alice ');
    await user.type(passwordBox(), 'alice-demo');
    await user.click(signInButton());
    await waitFor(() => expect(env.navigated).toEqual(['/alice/my-synth/']));
    expect(fake.api.passwordSignIn).toHaveBeenCalledTimes(1);
    expect(fake.api.passwordSignIn).toHaveBeenCalledWith({ login: 'alice', password: 'alice-demo', return: '/alice/my-synth/' });
  });

  it('Enter in the password field signs in too', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const env = renderSignIn(fake, '');
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo{Enter}');
    await waitFor(() => expect(env.navigated).toEqual(['/alice/']));
    expect(fake.api.passwordSignIn).toHaveBeenCalledWith({ login: 'alice', password: 'alice-demo' });
  });

  it.each(['?return=%2F%2Fevil.example%2F', '?return=https%3A%2F%2Fevil.example%2F', '?return=%2F_%2Fauth%2Flogin'])('an unsafe return (%s) is not sent', async (search) => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderSignIn(fake, search);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo{Enter}');
    await waitFor(() => expect(fake.api.passwordSignIn).toHaveBeenCalledWith({ login: 'alice', password: 'alice-demo' }));
  });

  it.each(['https://evil.example/', '//evil.example/', 'javascript:alert(1)', '/_/signin'])('a redirect that is not a same-site path (%s) goes to /', async (redirect) => {
    const fake = makeFakeCloud();
    fake.api.passwordSignIn.mockResolvedValueOnce({ redirect } as PasswordSignInResponse);
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo{Enter}');
    await waitFor(() => expect(env.navigated).toEqual(['/']));
  });

  it('a wrong login or password: says so, keeps the login, clears and focuses the password; nothing navigates', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'wrong{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong login or password');
    expect(loginBox()).toHaveValue('alice');
    expect(passwordBox()).toHaveValue('');
    expect(document.activeElement).toBe(passwordBox());
    expect(env.navigated).toEqual([]);
    // typing again clears the error once the next attempt starts, and works
    await user.type(passwordBox(), 'alice-demo{Enter}');
    await waitFor(() => expect(env.navigated).toEqual(['/alice/my-synth/']));
  });

  it.each([
    [new CloudApiError(429, 'Too many sign-in attempts — try again in 5 min.', undefined, 'cloud-rate-limited', 300), 'Too many sign-in attempts — try again in 5 min.', null],
    [new CloudApiError(503, 'Too many sign-ins at once — try again in 5 s.', undefined, 'busy', 5), 'Too many sign-ins at once — try again in 5 s.', null],
    [new CloudApiError(503, 'Sign-in is paused', 'The administrator is fixing the user list.', 'cloud-acl-invalid'), 'Sign-in is paused', 'The administrator is fixing the user list.'],
    [new CloudApiError(0, 'Could not reach halugraph — check your connection and try again.'), 'Could not reach halugraph', null],
  ])('%s is shown with its hint; the password stays', async (error, message, hint) => {
    const fake = makeFakeCloud();
    fake.failNext('passwordSignIn', error);
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    if (hint) expect(alert).toHaveTextContent(hint);
    expect(passwordBox()).toHaveValue('alice-demo');
    expect(env.navigated).toEqual([]);
  });

  it('one attempt at a time: while it runs the button is disabled and says so', async () => {
    const fake = makeFakeCloud();
    let finish!: (v: PasswordSignInResponse) => void;
    fake.api.passwordSignIn.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo');
    await user.click(signInButton());
    const busy = await screen.findByRole('button', { name: SIGN_IN_TEXT.busy });
    expect(busy).toBeDisabled();
    await user.type(passwordBox(), '{Enter}');
    // a submit that does not go through the button (a second Enter racing the render, a script): still one attempt
    fireEvent.submit(screen.getByRole('form', { name: SIGN_IN_TEXT.title }));
    expect(fake.api.passwordSignIn).toHaveBeenCalledTimes(1);
    finish({ redirect: '/alice/' });
    await waitFor(() => expect(env.navigated).toEqual(['/alice/']));
  });
});

describe('(installers) SignInPage with the downloads (spec §13.14 The sign-in page)', () => {
  const BLOCK = { windows: { href: '/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe', size: 3_412_345 }, installSh: 'https://halugraph.com/install.sh', all: '/_/download', macosPreview: true };
  const addBlock = (text: string) => document.head.insertAdjacentHTML('beforeend', `<script type="application/json" id="${DOWNLOADS_BLOCK_ID}">${text}</script>`);
  afterEach(() => document.getElementById(DOWNLOADS_BLOCK_ID)?.remove());
  const before = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  it('with #hlg-downloads: the downloads card, the "or" divider, then the sign-in card — in the first render', () => {
    addBlock(JSON.stringify(BLOCK));
    renderSignIn(makeFakeCloud());
    const downloads = screen.getByRole('heading', { name: DOWNLOADS_TEXT.heading });
    const or = screen.getByRole('separator');
    expect(or).toHaveTextContent(/^or$/);
    const signIn = screen.getByRole('heading', { name: SIGN_IN_TEXT.title });
    expect(before(downloads, or)).toBe(true);
    expect(before(or, signIn)).toBe(true);
    expect(before(or, signInButton())).toBe(true);
    expect(screen.getByRole('link', { name: DOWNLOADS_TEXT.windowsButton })).toHaveAttribute('href', BLOCK.windows.href);
  });

  it('the page opens at its top: with the downloads above the form, the Login field is not focused (focusing it would scroll the downloads away); without them it is', () => {
    addBlock(JSON.stringify(BLOCK));
    const first = renderSignIn(makeFakeCloud());
    expect(loginBox()).not.toHaveFocus();
    expect(first).toBeTruthy();
    cleanup();
    document.getElementById(DOWNLOADS_BLOCK_ID)?.remove();
    renderSignIn(makeFakeCloud());
    expect(loginBox()).toHaveFocus();
  });

  it('still exactly one element named "Sign in": the button (the e2e tests click it by name)', () => {
    addBlock(JSON.stringify(BLOCK));
    renderSignIn(makeFakeCloud());
    expect(screen.getAllByRole('button', { name: /sign in/i })).toHaveLength(1);
    expect(screen.queryAllByRole('link', { name: /sign in/i })).toEqual([]);
    expect(signInButton()).toBeInTheDocument();
  });

  it('signing in still works with the downloads on the page', async () => {
    addBlock(JSON.stringify(BLOCK));
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const env = renderSignIn(fake);
    await user.type(loginBox(), 'alice');
    await user.type(passwordBox(), 'alice-demo{Enter}');
    await waitFor(() => expect(env.navigated).toEqual(['/alice/my-synth/']));
  });

  it('without the block, or with one that does not parse: the page as before — no downloads, no divider', () => {
    for (const text of [null, 'not json', JSON.stringify({ ...BLOCK, all: 'https://evil.example/' })]) {
      if (text !== null) addBlock(text);
      const { unmount } = render(<DashboardApp env={makeTestEnv(makeFakeCloud(), { location: { pathname: '/_/signin', search: '', host: 'halugraph.com' } })} theme="dark" />);
      expect(screen.queryByText(DOWNLOADS_TEXT.heading), String(text)).toBeNull();
      expect(screen.queryByRole('separator'), String(text)).toBeNull();
      expect(screen.getByRole('heading', { name: SIGN_IN_TEXT.title })).toBeInTheDocument();
      unmount();
      document.getElementById(DOWNLOADS_BLOCK_ID)?.remove();
    }
  });
});
