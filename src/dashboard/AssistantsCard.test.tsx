import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NOTICE_STORAGE_KEY } from './AssistantsCard';
import { CloudApiError } from './api';
import { DashboardApp } from './App';
import { ASSISTANTS_TEXT as T, namesOf } from './assistantsText';
import { makeAssistants, makeFakeCloud, makeMe, makeTestEnv, type FakeCloud } from './test/fakeCloud';

function connected(extra: Parameters<typeof makeAssistants>[0] = {}, me: Parameters<typeof makeMe>[0] = {}): FakeCloud {
  const fake = makeFakeCloud({ me: makeMe({ assistants: true, ...me }) });
  fake.state.assistants = makeAssistants(extra);
  return fake;
}
function open(fake: FakeCloud, extra: Parameters<typeof makeTestEnv>[1] = {}) {
  const env = makeTestEnv(fake, extra);
  const view = render(<DashboardApp env={env} theme="dark" />);
  return { env, user: userEvent.setup(), ...view };
}
const card = () => screen.findByTestId('assistants');
const rows = async () => within(await card()).findAllByTestId('assistant-row');
const confirm = async (user: ReturnType<typeof userEvent.setup>, title: string, button: string) => {
  const dialog = await screen.findByRole('dialog', { name: title });
  await user.click(within(dialog).getByRole('button', { name: button }));
};

beforeEach(() => localStorage.clear());

describe('without assistants on the site', () => {
  it('nothing is shown, nothing is asked, and ending a session asks no question', async () => {
    const fake = makeFakeCloud();
    const { user } = open(fake);
    await user.click(await screen.findByRole('button', { name: 'End session on Safari on iOS' }));
    await waitFor(() => expect(fake.api.endSession).toHaveBeenCalledWith('s-phone'));
    await user.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    expect(await screen.findByRole('dialog', { name: 'Sign out everywhere?' })).not.toHaveTextContent(/assistant/i);
    expect(screen.queryByTestId('assistants')).toBeNull();
    expect(screen.queryByTestId('assistant-notice')).toBeNull();
    expect(fake.api.assistants).not.toHaveBeenCalled();
  });
});

describe('Connected assistants (spec §13.19 In the account)', () => {
  it('lists each with what it may do, since when, from where and when it was used', async () => {
    open(connected());
    const [claude, chatgpt] = await rows();
    expect(claude).toHaveTextContent('Claude');
    expect(claude).toHaveTextContent(T.work);
    expect(claude).toHaveTextContent(/connected 1 h ago from Chrome on iOS · last used 2 min ago/);
    expect(chatgpt).toHaveTextContent(T.look);
    expect(chatgpt).not.toHaveTextContent(T.work);
    expect(chatgpt).toHaveTextContent(T.unused);
    expect(claude).toHaveTextContent(/Ends 2026-10-31 .* if it is not used/);
  });

  it('says "at the latest" once the 90 days are the nearer end', async () => {
    const fake = connected();
    Object.assign(fake.state.assistants!.assistants[0], { connectedAt: '2026-07-20T11:00:00.000Z', expiresAt: '2026-10-18T11:00:00.000Z' });
    open(fake);
    const [claude] = await rows();
    expect(claude).toHaveTextContent(/Ends 2026-10-18 .* at the latest/);
    expect(claude).not.toHaveTextContent('if it is not used');
  });

  it('copies the address, and says when that did not work', async () => {
    const { env, user, unmount } = open(connected());
    expect(await screen.findByTestId('assistant-address')).toHaveTextContent('https://halugraph.com/_/mcp');
    await user.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(env.copied).toEqual(['https://halugraph.com/_/mcp']);
    expect(await screen.findByText(T.copied)).toBeInTheDocument();
    unmount();
    open(connected(), { copy: async () => false });
    await user.click(await screen.findByRole('button', { name: 'Copy address' }));
    expect(await screen.findByText(T.copyFailed)).toBeInTheDocument();
  });

  it('shows the steps only for the assistants this site lets in', async () => {
    const { user, unmount } = open(connected({ assistants: [], clients: ['claude', 'extra-mine', 'constructor'] }));
    await user.click(await screen.findByRole('button', { name: 'Add it to Claude' }));
    expect(screen.getByRole('link', { name: 'claude.ai/customize/connectors' })).toHaveAttribute('href', 'https://claude.ai/customize/connectors');
    expect(screen.getByText(T.phone('Claude', 'claude.ai/customize/connectors'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add it to ChatGPT' })).toBeNull();
    expect(screen.getByText(T.none)).toBeInTheDocument();
    unmount();
    open(connected({ clients: undefined }));
    await rows();
    expect(screen.queryByRole('button', { name: /^Add it to/ })).toBeNull();
  });

  it('Disconnect asks, ends it and shows the new list', async () => {
    const fake = connected();
    const { user } = open(fake);
    await user.click(within((await rows())[1]).getByRole('button', { name: 'Disconnect ChatGPT' }));
    expect(fake.api.disconnectAssistant).not.toHaveBeenCalled();
    await confirm(user, 'Disconnect ChatGPT?', 'Disconnect');
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    expect(fake.api.disconnectAssistant).toHaveBeenCalledWith('c-chatgpt');
  });

  it('assistant-file-left stays on the card, and the list is read again', async () => {
    const fake = connected();
    const { user } = open(fake);
    const row = (await rows())[1];
    fake.failNext('disconnectAssistant', new CloudApiError(500, 'The assistant is disconnected, but that could not be saved', 'It may be connected again after halugraph restarts. Tell the person who runs this site.', 'assistant-file-left'));
    fake.state.assistants!.assistants.pop();
    await user.click(within(row).getByRole('button', { name: 'Disconnect ChatGPT' }));
    await confirm(user, 'Disconnect ChatGPT?', 'Disconnect');
    expect(await within(await card()).findByText(/could not be saved/)).toBeInTheDocument();
    expect(await card()).toHaveTextContent('It may be connected again after halugraph restarts');
    await waitFor(async () => expect(await rows()).toHaveLength(1));
  });

  it('one that is gone already counts as disconnected; other trouble is said and the row stays', async () => {
    const fake = connected();
    const { user } = open(fake);
    const button = async (name: string) => within(await card()).findByRole('button', { name: `Disconnect ${name}` });
    fake.failNext('disconnectAssistant', new CloudApiError(503, 'not now'));
    await user.click(await button('ChatGPT'));
    await confirm(user, 'Disconnect ChatGPT?', 'Disconnect');
    expect(await screen.findByText('Could not disconnect ChatGPT: not now')).toBeInTheDocument();
    expect(await rows()).toHaveLength(2);
    fake.state.assistants!.assistants.pop();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(await button('ChatGPT'));
    await confirm(user, 'Disconnect ChatGPT?', 'Disconnect');
    expect(await screen.findByText('ChatGPT is disconnected')).toBeInTheDocument();
    await waitFor(async () => expect(await rows()).toHaveLength(1));
  });

  it("another account signed in meanwhile: its 404 is no success, and its list is not shown", async () => {
    const fake = connected();
    const { user } = open(fake);
    const row = (await rows())[0];
    // the page stays alice's until its next refresh; the session is bob's now
    fake.api.me.mockResolvedValue(makeMe({ assistants: true, user: { ...fake.state.me.user, login: 'bob' } }));
    fake.state.assistants!.assistants = [];
    await user.click(within(row).getByRole('button', { name: 'Disconnect Claude' }));
    await confirm(user, 'Disconnect Claude?', 'Disconnect');
    expect(await screen.findByText(T.otherAccount)).toBeInTheDocument();
    expect(screen.queryByText(T.disconnected('Claude'))).toBeNull();
    expect(await rows()).toHaveLength(2);
  });

  it('a 404 for one that is still in the list, or a list that cannot be read, claims nothing', async () => {
    const fake = connected();
    const { user } = open(fake);
    const press = async () => {
      fake.failNext('disconnectAssistant', new CloudApiError(404, 'no such assistant'));
      await user.click(within((await rows())[0]).getByRole('button', { name: 'Disconnect Claude' }));
      await confirm(user, 'Disconnect Claude?', 'Disconnect');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    await press();
    expect(await screen.findByText('Could not disconnect Claude')).toBeInTheDocument();
    fake.failNext('assistants', new CloudApiError(503, 'not now'));
    await press();
    expect(await screen.findByText('Could not disconnect Claude: not now')).toBeInTheDocument();
    expect(screen.queryByText(T.disconnected('Claude'))).toBeNull();
    expect(await rows()).toHaveLength(2);
  });

  it('a list that cannot be loaded says so, the dashboard stands, and Try again loads it', async () => {
    const fake = connected();
    fake.failNext('assistants', new CloudApiError(500, 'no'));
    const { user } = open(fake);
    expect(await screen.findByText(T.loadFailed)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Projects' })).toBeInTheDocument();
    await user.click(within(await card()).getByRole('button', { name: 'Try again' }));
    expect(await rows()).toHaveLength(2);
  });

  it('an answer from before a Disconnect does not bring the row back', async () => {
    const fake = connected();
    const { user } = open(fake, { refreshIntervalMs: 50 });
    await rows();
    let late!: () => void;
    const old = makeAssistants();
    fake.api.assistants.mockImplementationOnce(() => new Promise((r) => (late = () => r(old))));
    await waitFor(() => expect(late).toBeTypeOf('function'));
    // from here on every refresh hangs, so only the late answer could change the list
    fake.api.assistants.mockImplementation(() => new Promise(() => {}));
    await user.click(within((await rows())[1]).getByRole('button', { name: 'Disconnect ChatGPT' }));
    await confirm(user, 'Disconnect ChatGPT?', 'Disconnect');
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    late();
    await new Promise((r) => setTimeout(r, 30));
    expect(await rows()).toHaveLength(1);
  });
});

describe('the notice of a new connection', () => {
  it('stands for a connection of the last 7 days, names the browser, and stays closed in this browser', async () => {
    const fake = connected();
    const { user, unmount } = open(fake);
    const notice = await screen.findByTestId('assistant-notice');
    expect(notice).toHaveTextContent(/Claude was connected to your account on 2026-10-01 .*, from Chrome on iOS\./);
    expect(notice).toHaveTextContent(T.noticeHintGithub);
    await user.click(screen.getByRole('button', { name: 'Close the notice about Claude' }));
    expect(screen.queryByTestId('assistant-notice')).toBeNull();
    unmount();
    const again = open(connected());
    await rows();
    expect(screen.queryByTestId('assistant-notice')).toBeNull();
    again.unmount();
    // another connection is another notice
    const other = connected();
    other.state.assistants!.assistants[0].id = 'c-new';
    open(other);
    expect(await screen.findByTestId('assistant-notice')).toBeInTheDocument();
  });

  it('several new ones share one notice, which leads to the card and closes them all', async () => {
    const fake = connected();
    const [claude] = fake.state.assistants!.assistants;
    fake.state.assistants!.assistants = [claude, { ...claude, id: 'c-2', connectedAt: '2026-10-01T11:30:00Z', browser: undefined }, { ...claude, id: 'c-3', name: 'ChatGPT', connectedAt: '2026-09-30T11:00:00Z' }];
    const { user, unmount } = open(fake);
    const notice = await screen.findByTestId('assistant-notice');
    expect(notice).toHaveTextContent(/^3 assistants were connected to your account in the last 7 days: Claude and ChatGPT\. The newest: 2026-10-01 \d\d:30\. If one was not you/);
    await user.click(within(notice).getByRole('button', { name: T.show }));
    await waitFor(() => expect(screen.getByTestId('assistants')).toHaveFocus());
    await user.click(within(notice).getByRole('button', { name: 'Close the notice about new assistants' }));
    expect(screen.queryByTestId('assistant-notice')).toBeNull();
    unmount();
    open(fake);
    await rows();
    expect(screen.queryByTestId('assistant-notice')).toBeNull();
  });

  it('disconnects from the notice; broken storage shows it rather than hides it', async () => {
    localStorage.setItem(NOTICE_STORAGE_KEY, '{broken');
    const fake = connected({}, { passwordChange: true });
    const { user } = open(fake);
    const notice = await screen.findByTestId('assistant-notice');
    expect(notice).toHaveTextContent(T.noticeHint);
    await user.click(within(notice).getByRole('button', { name: 'Disconnect Claude' }));
    await confirm(user, 'Disconnect Claude?', 'Disconnect');
    await waitFor(() => expect(screen.queryByTestId('assistant-notice')).toBeNull());
    expect(fake.api.disconnectAssistant).toHaveBeenCalledWith('c-claude');
  });
});

describe('what else ends a connection says so', () => {
  it('ending the session that approved Claude asks first and names it; another session does not', async () => {
    const fake = connected();
    fake.state.sessions.push({ ...fake.state.sessions[1], id: 's-other', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/140.0' });
    const { user } = open(fake);
    await rows();
    await user.click(screen.getByRole('button', { name: 'End session on Firefox on Windows' }));
    await waitFor(() => expect(fake.api.endSession).toHaveBeenCalledWith('s-other'));
    await user.click(screen.getByRole('button', { name: 'End session on Safari on iOS' }));
    const dialog = await screen.findByRole('dialog', { name: T.endSessionTitle });
    expect(dialog).toHaveTextContent(T.endSession('Claude'));
    expect(fake.api.endSession).toHaveBeenCalledTimes(1);
    await confirm(user, T.endSessionTitle, 'End');
    await waitFor(() => expect(fake.api.endSession).toHaveBeenLastCalledWith('s-phone'));
    await waitFor(async () => expect(await rows()).toHaveLength(1));
  });

  it('Sign out everywhere and the password card', async () => {
    const { user } = open(connected({}, { passwordChange: true }));
    await rows();
    expect(within(screen.getByTestId('password')).getByText(T.password)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
    expect(await screen.findByRole('dialog', { name: 'Sign out everywhere?' })).toHaveTextContent('Your assistants are disconnected too: Claude and ChatGPT.');
  });

  it('namesOf', () => {
    const n = (...names: string[]) => namesOf(names.map((name) => ({ name })));
    expect([n(), n('A'), n('A', 'A'), n('A', 'B'), n('A', 'B', 'C')]).toEqual(['', 'A', 'A', 'A and B', 'A, B and C']);
  });
});
