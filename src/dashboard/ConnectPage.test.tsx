import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloudApiError } from './api';
import { DashboardApp } from './App';
import { CONNECT_TEXT as T, PRIVACY_TEXT } from './assistantsText';
import type { DashEnv } from './env';
import { GUARD_MS } from './ConnectPage';
import { makeAssistantRequest, makeFakeCloud, makeTestEnv, type FakeCloud } from './test/fakeCloud';

const WAIT = { timeout: 5000 };
const DONE = 'https://claude.ai/api/mcp/auth_callback?code=c0de&state=s';

function open(fake: FakeCloud, search = '?request=req-1', extra: Partial<DashEnv> = {}) {
  const env = makeTestEnv(fake, { location: { pathname: '/_/connect', search, host: 'halugraph.com' }, ...extra });
  render(<DashboardApp env={env} theme="dark" />);
  return { env, user: userEvent.setup() };
}
const withRequest = (extra: Parameters<typeof makeAssistantRequest>[0] = {}) => {
  const fake = makeFakeCloud();
  fake.state.assistantRequest = makeAssistantRequest(extra);
  return fake;
};
const connectButton = () => screen.findByRole('button', { name: 'Connect' });
const waiting = (b: HTMLElement) => b.getAttribute('aria-disabled') === 'true';
const ready = async () => {
  const b = await connectButton();
  await waitFor(() => expect(b.matches(':disabled') || waiting(b)).toBe(false), WAIT);
  return b;
};

describe('ConnectPage (spec §13.19 The page)', () => {
  it('says who asks, as whom, where one returns to, what it can and cannot do, and what happens to the texts', async () => {
    open(withRequest());
    expect(await screen.findByRole('heading', { name: 'Connect Claude to halugraph?' })).toBeInTheDocument();
    expect(screen.getByTestId('connect-login')).toHaveTextContent('alice');
    expect(screen.getByTestId('connect-host')).toHaveTextContent('claude.ai');
    for (const text of [T.read, T.always, T.work, T.workHint, PRIVACY_TEXT.passed, PRIVACY_TEXT.notes(), PRIVACY_TEXT.secrets, T.justAsked('Claude'), T.anyTime]) expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByText(new RegExp('It cannot delete, publish or push'))).toHaveTextContent(T.agentsCan('Claude'));
    expect(screen.queryByLabelText('Current password')).toBeNull();
    expect(screen.queryByText(T.local)).toBeNull();
  });

  it('Connect approves both rights and replaces the page with the way back; the code is in no link', async () => {
    const fake = withRequest();
    const { env, user } = open(fake);
    await user.click(await ready());
    await waitFor(() => expect(env.replaced).toEqual([DONE]));
    expect(fake.api.approveAssistant).toHaveBeenCalledWith('req-1', { scopes: ['projects:read', 'projects:work'] });
    expect(screen.getByText(T.agreedText('Claude'))).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('c0de');
    expect(screen.queryByRole('button', { name: /^Back to/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
  });

  it('unticked, only looking is approved, and the sentence about the agents goes', async () => {
    const fake = withRequest();
    const { env, user } = open(fake);
    const box = await screen.findByRole('checkbox', { name: new RegExp(T.work) });
    expect(box).toBeChecked();
    await user.click(box);
    expect(screen.queryByText(new RegExp('But your agents'))).toBeNull();
    await user.click(await ready());
    await waitFor(() => expect(env.replaced).toHaveLength(1));
    expect(fake.api.approveAssistant).toHaveBeenCalledWith('req-1', { scopes: ['projects:read'] });
  });

  it('a request that asks only to look offers nothing to tick', async () => {
    const fake = withRequest({ scopes: ['projects:read'] });
    const { user, env } = open(fake);
    await user.click(await ready());
    expect(screen.queryByRole('checkbox')).toBeNull();
    await waitFor(() => expect(env.replaced).toHaveLength(1));
    expect(fake.api.approveAssistant).toHaveBeenCalledWith('req-1', { scopes: ['projects:read'] });
  });

  it('Connect waits a moment, at the start and when the window comes back to the front', async () => {
    const fake = withRequest();
    open(fake);
    expect(waiting(await connectButton())).toBe(true);
    // the form cannot be sent another way meanwhile
    fireEvent.submit(screen.getByRole('form'));
    const b = await ready();
    b.focus();
    fireEvent(window, new Event('focus'));
    expect(waiting(b)).toBe(true);
    fireEvent.click(b);
    await ready();
    expect(b).toHaveFocus();
    expect(fake.api.approveAssistant).not.toHaveBeenCalled();
  });

  it('the moment begins when the button appears, however long the request took', async () => {
    const fake = withRequest();
    let answer!: () => void;
    fake.api.assistantRequest.mockImplementationOnce(() => new Promise((r) => (answer = () => r(makeAssistantRequest()))));
    open(fake);
    await new Promise((r) => setTimeout(r, GUARD_MS + 200));
    act(answer);
    const b = await connectButton();
    expect(waiting(b)).toBe(true);
    fireEvent.click(b);
    await ready();
    expect(fake.api.approveAssistant).not.toHaveBeenCalled();
  });

  it('Cancel refuses and goes back', async () => {
    const fake = withRequest();
    const { env, user } = open(fake);
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(env.replaced).toEqual(['https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s']));
    expect(screen.getByRole('heading', { name: T.refused })).toBeInTheDocument();
    // the address may not have opened
    await user.click(screen.getByRole('button', { name: 'Back to claude.ai' }));
    expect(env.replaced).toHaveLength(2);
    expect(fake.api.approveAssistant).not.toHaveBeenCalled();
  });

  it('an older sign-in needs the password: a wrong one is said at the field, the right one connects', async () => {
    const fake = withRequest({ fresh: false });
    const { env, user } = open(fake);
    const field = await screen.findByLabelText('Current password');
    expect(screen.getByText(T.passwordNeeded)).toBeInTheDocument();
    expect(await connectButton()).toBeDisabled();
    await user.type(field, 'nope');
    await user.click(await ready());
    expect(await screen.findByText('That is not your current password')).toBeInTheDocument();
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
    await user.type(field, 'alice-demo');
    await ready();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(env.replaced).toEqual([DONE]));
    expect(fake.api.approveAssistant).toHaveBeenLastCalledWith('req-1', { scopes: ['projects:read', 'projects:work'], current: 'alice-demo' });
  });

  it('a sign-in that grew old while the page stood open asks for the password then', async () => {
    const fake = withRequest();
    fake.failNext('approveAssistant', new CloudApiError(403, 'Your sign-in is older than 10 minutes', 'Enter your password.', 'assistant-sign-in-again'));
    const { user } = open(fake);
    await user.click(await ready());
    expect(await screen.findByLabelText('Current password')).toBeInTheDocument();
  });

  it('GitHub: signs in once more and comes back to the same request', async () => {
    const { env, user } = open(withRequest({ fresh: false, freshBy: 'github' }));
    await user.click(await screen.findByRole('button', { name: 'Sign in with GitHub' }));
    expect(env.navigated).toEqual(['/_/auth/login?return=%2F_%2Fconnect%3Frequest%3Dreq-1']);
    expect(screen.queryByLabelText('Current password')).toBeNull();
  });

  it('Not you? ends the request, signs out and offers the way back', async () => {
    const fake = withRequest();
    const { env, user } = open(fake);
    await user.click(await screen.findByRole('button', { name: 'Not you?' }));
    expect(await screen.findByRole('heading', { name: T.signedOut })).toBeInTheDocument();
    expect(fake.api.refuseAssistant).toHaveBeenCalledWith('req-1');
    expect(fake.api.logout).toHaveBeenCalled();
    expect(env.replaced).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Back to claude.ai' }));
    expect(env.replaced).toEqual(['https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s']);
  });

  it('Not you? on a request that is over signs out and does not claim that nothing was connected', async () => {
    const fake = withRequest();
    const { user } = open(fake);
    const link = await screen.findByRole('button', { name: 'Not you?' });
    fake.state.assistantRequest = null;
    await user.click(link);
    expect(await screen.findByRole('heading', { name: T.signedOut })).toBeInTheDocument();
    expect(screen.getByText(T.signedOutGoneText)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/Nothing was connected/);
    expect(screen.queryByRole('button', { name: /^Back to/ })).toBeNull();
  });

  it('Not you? on a request that is over still signs out; without a sign-out it does not claim one', async () => {
    const fake = withRequest();
    const { user } = open(fake);
    const link = await screen.findByRole('button', { name: 'Not you?' });
    fake.state.assistantRequest = null;
    fake.failNext('logout', new CloudApiError(0, 'Could not reach halugraph'));
    await user.click(link);
    expect(await screen.findByText(/Could not sign out/)).toBeInTheDocument();
    expect(screen.queryByText(T.signedOut)).toBeNull();
    expect(document.body).not.toHaveTextContent(/Nothing was connected/);
  });

  it.each([['', 'no id'], ['?request=', 'an empty id'], ['?request=a%2Fb', 'no id of ours'], ['?request=other', "somebody else's"]])('%s: ended (%s)', async (search) => {
    const fake = withRequest();
    open(fake, search);
    expect(await screen.findByRole('heading', { name: T.ended })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: T.account })).toHaveAttribute('href', '/_/auth/login');
    if (search !== '?request=other') expect(fake.api.assistantRequest).not.toHaveBeenCalled();
  });

  it('a request that ends while the page is open says so at Connect', async () => {
    const fake = withRequest();
    const { env, user } = open(fake);
    const b = await ready();
    fake.state.assistantRequest = null;
    await user.click(b);
    expect(await screen.findByRole('heading', { name: T.ended })).toBeInTheDocument();
    expect(env.replaced).toEqual([]);
  });

  it('five are connected: says what to do, and looks again', async () => {
    const fake = withRequest();
    const { user } = open(fake);
    const b = await ready();
    fake.state.assistantRequest!.full = true;
    await user.click(b);
    expect(await screen.findByText(T.full)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    delete fake.state.assistantRequest!.full;
    await user.click(screen.getByRole('button', { name: T.again }));
    // Connect stands where Try again was: a second press agrees to nothing
    const next = await connectButton();
    expect(waiting(next)).toBe(true);
    fireEvent.click(next);
    await ready();
    expect(fake.api.approveAssistant).toHaveBeenCalledTimes(1);
  });

  it('a program on this computer is named as one', async () => {
    open(withRequest({ client: 'local', name: 'A program on this computer', returnHost: '127.0.0.1:4711', local: true }));
    expect(await screen.findByRole('heading', { name: 'Connect a program on this computer to halugraph?' })).toBeInTheDocument();
    expect(screen.getByText(T.local)).toBeInTheDocument();
  });

  it.each(['javascript:alert(1)', 'https://evil.example/?code=c0de', 'http://claude.ai/?code=c0de', 'https://claude.ai@evil.example/', 'https://x@claude.ai/', 'nothing'])('never leaves for %s', async (redirect) => {
    const fake = withRequest();
    fake.api.approveAssistant.mockResolvedValueOnce({ redirect });
    const { env, user } = open(fake);
    await user.click(await ready());
    expect(await screen.findByText(T.badRedirect)).toBeInTheDocument();
    expect(env.replaced).toEqual([]);
  });

  it('other trouble keeps the page: no connection, too many tries, a list that cannot load', async () => {
    const fake = withRequest();
    fake.failNext('assistantRequest', new CloudApiError(0, 'Could not reach halugraph'));
    const { env, user } = open(fake);
    expect(await screen.findByText('Could not reach halugraph')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    fake.failNext('approveAssistant', new CloudApiError(429, 'Too many attempts. Try again in 5 minutes.', undefined, 'cloud-rate-limited', 300));
    await user.click(await ready());
    expect(await screen.findByText('Too many attempts. Try again in 5 minutes.')).toBeInTheDocument();
    await ready();
    expect(env.replaced).toEqual([]);
  });
});
