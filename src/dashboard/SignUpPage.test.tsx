/** *(spec §13.3 Sign-up with a CD-Key)* The sign-up page, and the way to it from the sign-in page. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CD_KEY_FORMAT_TEXT, cdKeyCheck, formatCdKey } from '../shared/cdKey';
import type { SignUpResponse } from '../shared/cloudApi';
import { SIGNUP_LOGIN_TEXT } from '../shared/signupLogin';
import { SIGNUP_PASSWORD_TEXT } from '../shared/signupPassword';
import { CloudApiError } from './api';
import { DashboardApp } from './App';
import { SIGN_IN_TEXT } from './SignInPage';
import { SIGN_UP_TEXT } from './SignUpPage';
import { makeFakeCloud, makeTestEnv, type FakeCloud } from './test/fakeCloud';

const BODY = 'BCDFGHJKMNPQRTVWXY3479BC';
const KEY = formatCdKey(BODY + cdKeyCheck(BODY));
const PW = 'a long password';

function meta(content: 'open' | 'closed' | null) {
  document.querySelector('meta[name="halugraph-signup"]')?.remove();
  if (content) document.head.insertAdjacentHTML('beforeend', `<meta name="halugraph-signup" content="${content}" data-storage-gb="5">`);
}
afterEach(() => meta(null));

function open(fake: FakeCloud = makeFakeCloud(), search = '', pathname = '/_/signup') {
  const env = makeTestEnv(fake, { location: { pathname, search, host: 'Halugraph.com' } });
  render(<DashboardApp env={env} theme="dark" />);
  return { env, fake, user: userEvent.setup() };
}
const keyBox = () => screen.getByRole('textbox', { name: SIGN_UP_TEXT.key }) as HTMLInputElement;
const loginBox = () => screen.getByRole('textbox', { name: SIGN_UP_TEXT.login }) as HTMLInputElement;
const passwordBox = () => screen.getByLabelText(SIGN_UP_TEXT.password) as HTMLInputElement;
const button = () => screen.getByRole('button', { name: SIGN_UP_TEXT.submit });
async function fill(user: ReturnType<typeof userEvent.setup>, key = KEY, login = 'cora', password = PW) {
  for (const [box, text] of [[keyBox(), key], [loginBox(), login], [passwordBox(), password]] as const) {
    await user.clear(box);
    if (text) await user.type(box, text);
  }
}

describe('SignUpPage', () => {
  beforeEach(() => meta('open'));

  it('three fields with what phones and password managers need, the texts, and no e-mail', () => {
    const { fake } = open();
    expect(screen.getByRole('heading', { level: 1, name: 'Create your halugraph account' })).toBeInTheDocument();
    expect(document.title).toBe('Sign up — halugraph');
    expect(keyBox()).toHaveFocus();
    expect(keyBox()).toHaveAttribute('autocapitalize', 'characters');
    expect(keyBox()).toHaveAttribute('autocomplete', 'off');
    expect(keyBox()).toHaveAttribute('spellcheck', 'false');
    expect(loginBox()).toHaveAttribute('autocomplete', 'username');
    expect(loginBox()).toHaveAttribute('autocapitalize', 'none');
    expect(passwordBox()).toHaveAttribute('autocomplete', 'new-password');
    expect(keyBox()).toHaveAccessibleDescription('25 characters, like BCDFG-HJKMN-…');
    expect(loginBox()).toHaveAccessibleDescription('3 to 30 lower-case letters, digits and hyphens. It is part of your web address: halugraph.com/bob/');
    expect(passwordBox()).toHaveAccessibleDescription('At least 10 characters.');
    for (const t of [
      'You get 5 GB of space.',
      "We don't ask for an e-mail address. If you lose your password, only the person who runs halugraph.com can reset it.",
      'The person who runs halugraph.com can read what is in your workspace. halugraph.com keeps no backups: Push or Download .zip is your backup.',
    ])
      expect(screen.getByText(t)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/_/signin');
    for (const m of Object.values(fake.api)) expect(m).not.toHaveBeenCalled();
  });

  it('shows the address with the login being typed, and the example while there is none that could be one', async () => {
    const { user } = open();
    const address = (login: string) => `3 to 30 lower-case letters, digits and hyphens. It is part of your web address: halugraph.com/${login}/`;
    await user.type(loginBox(), 'Cora');
    expect(loginBox()).toHaveAccessibleDescription(address('cora'));
    await user.type(loginBox(), ' x');
    expect(loginBox()).toHaveAccessibleDescription(address('bob'));
    await user.clear(loginBox());
    expect(loginBox()).toHaveAccessibleDescription(address('bob'));
  });

  it('signs up: the key with its dashes, a lower-case login, the password as typed, the return; then goes where the gateway says', async () => {
    const { env, fake, user } = open(undefined, '?return=%2Fbob%2Fx%2F');
    await fill(user, KEY.replace(/-/g, '').toLowerCase(), 'Cora');
    expect(keyBox()).toHaveValue(KEY);
    expect(loginBox()).toHaveValue('cora');
    await user.click(button());
    await waitFor(() => expect(env.navigated).toEqual(['/bob/x/']));
    expect(fake.api.signUp).toHaveBeenCalledExactlyOnceWith({ key: KEY, login: 'cora', password: PW, return: '/bob/x/' });
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/_/signin?return=%2Fbob%2Fx%2F');
  });

  it('a pasted key, and Enter in the last field', async () => {
    const { env, user } = open();
    await user.click(keyBox());
    await user.paste(`017  ${KEY}\n`);
    expect(keyBox()).toHaveValue(KEY);
    await user.type(loginBox(), 'cora');
    await user.type(passwordBox(), `${PW}{Enter}`);
    await waitFor(() => expect(env.navigated).toEqual(['/cora/']));
  });

  it('typing in the middle of the key and Backspace over a dash keep the caret', async () => {
    const { user } = open();
    await user.type(keyBox(), 'BCDFGHJ');
    await user.type(keyBox(), 'X', { initialSelectionStart: 2, initialSelectionEnd: 2 });
    expect([keyBox().value, keyBox().selectionStart]).toEqual(['BCXDF-GHJ', 3]);
    await user.type(keyBox(), '{Backspace}', { initialSelectionStart: 6, initialSelectionEnd: 6 });
    expect([keyBox().value, keyBox().selectionStart]).toEqual(['BCXDF-GHJ', 5]);
    await user.keyboard('{Backspace}');
    expect(keyBox()).toHaveValue('BCXDG-HJ');
  });

  it('checks everything itself first: no request, a text under each field, focus on the first; typing clears it', async () => {
    const { fake, user } = open();
    await fill(user, KEY.slice(0, -1) + (KEY.endsWith('B') ? 'C' : 'B'), 'admin', 'short');
    await user.click(button());
    expect(keyBox()).toHaveAccessibleDescription(CD_KEY_FORMAT_TEXT);
    expect(keyBox()).toBeInvalid();
    expect(keyBox()).toHaveFocus();
    expect(loginBox()).toHaveAccessibleDescription(SIGNUP_LOGIN_TEXT['cloud-login-taken']);
    expect(passwordBox()).toHaveAccessibleDescription(SIGNUP_PASSWORD_TEXT);
    expect(fake.api.signUp).not.toHaveBeenCalled();
    await user.type(loginBox(), 'x');
    expect(loginBox()).toBeValid();
    expect(passwordBox()).toBeInvalid();
  });

  it('the empty form says what is missing', async () => {
    const { fake, user } = open();
    await user.click(button());
    expect(keyBox()).toHaveFocus();
    expect(loginBox()).toHaveAccessibleDescription(SIGNUP_LOGIN_TEXT['cloud-login-form']);
    expect(fake.api.signUp).not.toHaveBeenCalled();
  });

  it.each([
    ['key', 403, 'cloud-cdkey-unknown', 'This CD-Key does not exist on halugraph.com.', keyBox],
    ['login', 409, 'cloud-login-taken', 'That login name is not available. Try another one.', loginBox],
    ['password', 400, 'cloud-password-weak', SIGNUP_PASSWORD_TEXT, passwordBox],
  ] as const)('a refusal about the %s stands under it and gets the focus; every field stays', async (field, status, code, text, box) => {
    const { env, fake, user } = open();
    fake.failNext('signUp', new CloudApiError(status, text, undefined, code, undefined, false, field));
    await fill(user);
    await user.click(button());
    await waitFor(() => expect(box()).toHaveAccessibleDescription(text));
    expect(box()).toHaveFocus();
    expect([keyBox().value, loginBox().value, passwordBox().value]).toEqual([KEY, 'cora', PW]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(env.navigated).toEqual([]);
  });

  it('a used key and a created account link the sign-in', async () => {
    const { fake, user } = open(undefined, '?return=%2Fbob%2Fx%2F');
    fake.failNext('signUp', new CloudApiError(409, 'This CD-Key has already been used. If it was you, sign in.', undefined, 'cloud-cdkey-used', undefined, false, 'key'));
    await fill(user);
    await user.click(button());
    await waitFor(() => expect(keyBox()).toBeInvalid());
    expect(screen.getAllByRole('link', { name: 'Sign in' }).map((l) => l.getAttribute('href'))).toEqual(['/_/signin?return=%2Fbob%2Fx%2F', '/_/signin?return=%2Fbob%2Fx%2F']);
    fake.failNext('signUp', new CloudApiError(503, 'Your account was created. Sign in with your new login and password.', undefined, 'cloud-signup-signin'));
    await user.click(button());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Your account was created.');
    expect(alert.querySelector('a')).toHaveAttribute('href', '/_/signin?return=%2Fbob%2Fx%2F');
  });

  it('a refusal about nothing in particular stands above the form, the password stays; an unknown error clears the password', async () => {
    const { fake, user } = open();
    fake.failNext('signUp', new CloudApiError(429, 'Too many attempts. Try again in 9 minute(s).', undefined, 'cloud-rate-limited', 540));
    await fill(user);
    await user.click(button());
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many attempts. Try again in 9 minute(s).');
    expect(passwordBox()).toHaveValue(PW);
    fake.failNext('signUp', new CloudApiError(0, 'Could not reach halugraph — check your connection and try again.'));
    await user.click(button());
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not reach halugraph'));
    expect([keyBox().value, loginBox().value, passwordBox().value]).toEqual([KEY, 'cora', '']);
  });

  it('one attempt at a time', async () => {
    const { env, fake, user } = open();
    let finish!: (v: SignUpResponse) => void;
    fake.api.signUp.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await fill(user);
    await user.click(button());
    expect(await screen.findByRole('button', { name: 'Creating your account…' })).toBeDisabled();
    fireEvent.submit(screen.getByRole('form', { name: SIGN_UP_TEXT.title }));
    expect(fake.api.signUp).toHaveBeenCalledTimes(1);
    finish({ redirect: '//evil.example/' });
    await waitFor(() => expect(env.navigated).toEqual(['/']));
  });

  it('Show and Hide the password', async () => {
    const { user } = open();
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(passwordBox()).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(passwordBox()).toHaveAttribute('type', 'password');
  });

  it('closed: it says so, without a form, with the way to the sign-in', () => {
    meta('closed');
    open();
    expect(screen.getByRole('alert')).toHaveTextContent('Sign-up is closed right now.');
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/_/signin');
  });
});

describe('the sign-in page', () => {
  it('open: links the sign-up with the return and drops "you were given"; closed or none: as before', () => {
    meta('open');
    open(undefined, '?return=%2Fbob%2F', '/_/signin');
    expect(screen.getByText('Use your login and password.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign up' })).toHaveAttribute('href', '/_/signup?return=%2Fbob%2F');
    expect(screen.queryByText(SIGN_IN_TEXT.footer)).toBeNull();
  });

  it.each(['closed', null] as const)('%s: no link', (state) => {
    meta(state);
    open(undefined, '', '/_/signin');
    expect(screen.getByText(SIGN_IN_TEXT.intro)).toBeInTheDocument();
    expect(screen.getByText(SIGN_IN_TEXT.footer)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign up' })).toBeNull();
  });
});
