/**
 * New project → **Template** (spec §13.8 New project from a template): the dialog's choice, the progress while the
 * workspace clones the template, **Hide**, the gateway's errors, keyboard and screen-reader access. *(spec §13.7
 * Preview access)* The words of the Preview link dialog and its rotate confirmation. The rest of the project dialogs
 * is covered through the whole page in DashboardPage.test.tsx.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CloudProjectTemplate } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { DashboardPage } from './DashboardPage';
import { DashEnvProvider, type DashEnv } from './env';
import { EMPTY_PROJECT_TEXT, NewProjectDialog, PREVIEW_LINK_TEXT, PUBLISH_INSTEAD_TEXT, PreviewDialog, ROTATE_PREVIEW_TEXT, TEMPLATE_COPY_TEXT, TEMPLATE_DESCRIPTION_HELP } from './ProjectDialogs';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { makeFakeCloud, makeMe, makeProject, makeTemplates, makeTestEnv, TEMPLATE_UNAVAILABLE, type FakeCloud } from './test/fakeCloud';

function renderPage(fake: FakeCloud, extra: Partial<DashEnv> = {}) {
  const env = makeTestEnv(fake, extra);
  const utils = render(
    <ThemeModeProvider initial="dark">
      <DashEnvProvider env={env}>
        <ToastProvider>
          <DashboardPage login="alice" />
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
  return { env, ...utils };
}

const loaded = () => screen.findAllByTestId('project-row');
const row = (slug: string) => screen.queryAllByTestId('project-row').find((r) => r.getAttribute('data-slug') === slug);
/** An operation that never ends until the test lowers `opPolls` again. */
const HOLD = 1e9;

/** Every distinct text the elements matching `selector` showed from now on (a MutationObserver: nothing is missed). */
function recordTexts(selector: string): { texts: () => string[]; stop: () => void } {
  const seen: string[] = [];
  const note = () => {
    for (const el of document.querySelectorAll(selector)) {
      const t = (el.textContent ?? '').trim();
      if (t && !seen.includes(t)) seen.push(t);
    }
  };
  const mo = new MutationObserver(note);
  mo.observe(document.body, { subtree: true, childList: true, characterData: true });
  note();
  return { texts: () => [...seen], stop: () => mo.disconnect() };
}

/** Open New project, type the name, choose the template (by its title) → the dialog. */
async function startDialog(user: ReturnType<typeof userEvent.setup>, slug: string, template?: string) {
  await user.click(screen.getByRole('button', { name: 'New project' }));
  const dlg = await screen.findByRole('dialog', { name: 'New project' });
  await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), slug);
  if (template !== undefined) await user.click(within(dlg).getByRole('radio', { name: template }));
  return dlg;
}

function withTemplates(extra: Parameters<typeof makeMe>[0] = {}) {
  return makeFakeCloud({ me: makeMe({ projectTemplates: makeTemplates(), ...extra }) });
}

describe('New project → Template (spec §13.8)', () => {
  it('without templates there is no Template choice (list absent or empty) — the dialog is as before', async () => {
    for (const me of [makeMe(), makeMe({ projectTemplates: [] })]) {
      const fake = makeFakeCloud({ me });
      const user = userEvent.setup();
      const { unmount } = renderPage(fake);
      await loaded();
      const dlg = await startDialog(user, 'drums');
      expect(within(dlg).queryByRole('radiogroup')).toBeNull();
      expect(within(dlg).queryByText('Template')).toBeNull();
      expect(within(dlg).getByText('What the app should become — the agent reads it.')).toBeInTheDocument();
      await user.click(within(dlg).getByRole('button', { name: 'Create' }));
      expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'drums' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
      unmount();
    }
  });

  it('lists Empty project first (checked) and every template: its title names the radio, its description describes it', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    const group = within(dlg).getByRole('radiogroup', { name: 'Template' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['', 'haluworld', 'synth-starter']);
    expect(within(group).getByRole('radio', { name: 'Empty project' })).toBe(radios[0]);
    expect(within(group).getByRole('radio', { name: 'haluworld' })).toBe(radios[1]);
    expect(within(group).getByRole('radio', { name: 'Synth starter' })).toBe(radios[2]);
    expect(radios[0]).toBeChecked();
    expect(radios[0]).toHaveAccessibleDescription(EMPTY_PROJECT_TEXT);
    expect(radios[1]).toHaveAccessibleDescription('Hello, world: a small halugraph project to start from.');
    expect(radios[2]).toHaveAccessibleDescription('One oscillator, one filter, one output — play it in the preview.');
    // the order of the fields: name, template, title, description
    const order = [within(dlg).getByRole('textbox', { name: 'Project name' }), radios[0], within(dlg).getByRole('textbox', { name: 'Title (optional)' }), within(dlg).getByRole('textbox', { name: 'Description (optional)' })];
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fake.api.me).toHaveBeenCalled();
  });

  it('the arrow keys choose a template; the copy note and the description help follow the choice', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello');
    expect(within(dlg).queryByText(TEMPLATE_COPY_TEXT)).toBeNull();
    const empty = within(dlg).getByRole('radio', { name: 'Empty project' });
    act(() => empty.focus());
    await user.keyboard('{ArrowDown}');
    const halu = within(dlg).getByRole('radio', { name: 'haluworld' });
    expect(halu).toBeChecked();
    expect(halu).toHaveFocus();
    expect(within(dlg).getByText(TEMPLATE_COPY_TEXT)).toBeInTheDocument();
    expect(within(dlg).getByText(TEMPLATE_DESCRIPTION_HELP)).toBeInTheDocument();
    expect(within(dlg).getByRole('textbox', { name: 'Description (optional)' })).toHaveAccessibleDescription(TEMPLATE_DESCRIPTION_HELP);
    await user.keyboard('{ArrowUp}');
    expect(empty).toBeChecked();
    expect(within(dlg).queryByText(TEMPLATE_COPY_TEXT)).toBeNull();
    expect(within(dlg).getByText('What the app should become — the agent reads it.')).toBeInTheDocument();
  });

  it('Empty project with templates offered: no template is sent and the dialog closes at once, as before', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'drums', 'Empty project');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'drums' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created drums');
  });

  it('creates from a template: the dialog stays open with the progress, then closes; "Created <slug>" with Open; the list reloads', async () => {
    const fake = withTemplates();
    fake.opPolls = 3;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const progress = recordTexts('[data-testid="new-project-progress"]');
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.type(within(dlg).getByRole('textbox', { name: 'Title (optional)' }), 'Hello ✨');
    const mesBefore = fake.api.me.mock.calls.length;
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'hello', name: 'Hello ✨', template: 'haluworld' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    progress.stop();
    expect(progress.texts()).toEqual(['Starting your workspace…', 'Downloading the template “haluworld”…']);
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Created hello');
    expect(within(toast).getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://halugraph.com/alice/hello/');
    await waitFor(() => expect(row('hello')).toBeDefined());
    expect(fake.api.me.mock.calls.length).toBeGreaterThan(mesBefore);
    // the dialog polled the operation itself: the Projects card never showed it
    expect(screen.queryByTestId('running-op')).toBeNull();
    expect(fake.api.operation).toHaveBeenCalledTimes(3);
  });

  it('while it runs: a status the screen reader reads, inputs and Create off, Hide focused instead of Cancel', async () => {
    const fake = withTemplates();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    const status = await within(dlg).findByRole('status');
    expect(status).toHaveAttribute('data-testid', 'new-project-progress');
    await waitFor(() => expect(status).toHaveTextContent('Downloading the template “haluworld”…'));
    expect(within(status).getByRole('progressbar')).toBeInTheDocument();
    const hide = within(dlg).getByRole('button', { name: 'Hide' });
    expect(hide).toHaveFocus();
    expect(hide).toHaveAccessibleDescription('Downloading the template “haluworld”…');
    expect(within(dlg).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(within(dlg).getByRole('textbox', { name: 'Project name' })).toBeDisabled();
    expect(within(dlg).getByRole('textbox', { name: 'Title (optional)' })).toBeDisabled();
    expect(within(dlg).getByRole('textbox', { name: 'Description (optional)' })).toBeDisabled();
    for (const r of within(dlg).getAllByRole('radio')) expect(r).toBeDisabled();
    fake.opPolls = 0;
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created hello');
  });

  it('Hide hands the operation to the Projects card, whose toast reports the end', async () => {
    const fake = withTemplates();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(within(dlg).getByRole('status')).toHaveTextContent('Downloading the template “haluworld”…'));
    await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('running-op')).toHaveTextContent('Creating hello — Downloading the template “haluworld”…');
    fake.opPolls = 0;
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created hello');
    await waitFor(() => expect(screen.queryByTestId('running-op')).toBeNull());
    await waitFor(() => expect(row('hello')).toBeDefined());
    // reopened, the dialog is fresh
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const again = await screen.findByRole('dialog', { name: 'New project' });
    expect(within(again).getByRole('textbox', { name: 'Project name' })).toHaveValue('');
    expect(within(again).getByRole('radio', { name: 'Empty project' })).toBeChecked();
    expect(within(again).queryByRole('status')).toBeNull();
  });

  it('Escape while it runs hides too (the card takes over)', async () => {
    const fake = withTemplates();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await within(dlg).findByRole('status');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('running-op')).toHaveTextContent('Creating hello');
    fake.opPolls = 0;
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created hello');
  });

  it("a failed clone shows the gateway's message and hint in the dialog; the fields stay; Create tries again", async () => {
    const fake = withTemplates();
    fake.state.templateOutcome = { ...TEMPLATE_UNAVAILABLE };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.type(within(dlg).getByRole('textbox', { name: 'Title (optional)' }), 'Hello');
    await user.type(within(dlg).getByRole('textbox', { name: 'Description (optional)' }), 'A first try');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    const alert = await within(dlg).findByRole('alert');
    expect(alert).toHaveTextContent(TEMPLATE_UNAVAILABLE.message);
    expect(alert).toHaveTextContent(TEMPLATE_UNAVAILABLE.hint);
    expect(within(dlg).queryByRole('status')).toBeNull();
    const name = within(dlg).getByRole('textbox', { name: 'Project name' });
    expect(name).toHaveValue('hello');
    expect(name).toBeEnabled();
    expect(name).toHaveFocus();
    expect(within(dlg).getByRole('textbox', { name: 'Title (optional)' })).toHaveValue('Hello');
    expect(within(dlg).getByRole('textbox', { name: 'Description (optional)' })).toHaveValue('A first try');
    expect(within(dlg).getByRole('radio', { name: 'haluworld' })).toBeChecked();
    expect(within(dlg).getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(row('hello')).toBeUndefined();
    // again, now that the repository answers
    fake.state.templateOutcome = null;
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(fake.api.createProject).toHaveBeenLastCalledWith({ slug: 'hello', name: 'Hello', description: 'A first try', template: 'haluworld' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created hello');
  });

  it('a template no longer offered (400 unknown-template) and a second one at a time (409 busy) are said in the dialog', async () => {
    const fake = withTemplates();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    // the administrator removed synth-starter after the page loaded
    fake.state.me.projectTemplates = fake.state.me.projectTemplates!.filter((t) => t.id !== 'synth-starter');
    let dlg = await startDialog(user, 'synthy', 'Synth starter');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    const unknown = await within(dlg).findByRole('alert');
    expect(unknown).toHaveTextContent('that template is not offered here');
    expect(unknown).toHaveTextContent('Reload the page and choose another one.');
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeEnabled();
    // one runs (hidden into the card), a second is refused
    await user.click(within(dlg).getByRole('radio', { name: 'haluworld' }));
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await within(dlg).findByRole('status');
    await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    dlg = await startDialog(user, 'second', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(await within(dlg).findByRole('alert')).toHaveTextContent('another new project from a template is still being made — wait for it to finish');
    expect(within(dlg).queryByRole('status')).toBeNull();
    fake.opPolls = 0;
    await waitFor(() => expect(screen.queryByTestId('running-op')).toBeNull());
  });

  it('a poll the gateway refuses (500) is said in the dialog', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    fake.api.operation.mockRejectedValueOnce(new CloudApiError(500, 'the gateway broke'));
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(await within(dlg).findByRole('alert')).toHaveTextContent('the gateway broke');
    expect(within(dlg).queryByRole('status')).toBeNull();
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(within(dlg).getByRole('textbox', { name: 'Project name' })).toHaveFocus();
  });

  it('an operation the gateway forgot (404, e.g. it restarted) is said in the dialog', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    fake.api.operation.mockRejectedValueOnce(new CloudApiError(404, 'no such operation'));
    const dlg = await startDialog(user, 'hello', 'Synth starter');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(await within(dlg).findByRole('alert')).toHaveTextContent('The operation is no longer known — reload the page to see where it got.');
  });

  it('Enter in the name field creates from the chosen template', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'Synth starter');
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), '{Enter}');
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'hello', template: 'synth-starter' });
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created hello');
  });

  it('leaving the page while it runs stops the polling', async () => {
    const fake = withTemplates();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    const { unmount } = renderPage(fake);
    await loaded();
    const dlg = await startDialog(user, 'hello', 'haluworld');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(fake.api.operation.mock.calls.length).toBeGreaterThan(1));
    unmount();
    const calls = fake.api.operation.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.api.operation.mock.calls.length).toBeLessThanOrEqual(calls + 1);
  });
});

describe('NewProjectDialog alone', () => {
  function renderDialog(fake: FakeCloud, templates: CloudProjectTemplate[]) {
    const env = makeTestEnv(fake);
    const onStarted = vi.fn();
    const onCreated = vi.fn();
    const onClose = vi.fn();
    const ui = (t: CloudProjectTemplate[]) => (
      <ThemeModeProvider initial="light">
        <DashEnvProvider env={env}>
          <ToastProvider>
            <NewProjectDialog open taken={[]} login="alice" templates={t} onClose={onClose} onStarted={onStarted} onCreated={onCreated} />
          </ToastProvider>
        </DashEnvProvider>
      </ThemeModeProvider>
    );
    const utils = render(ui(templates));
    return { ...utils, rerenderWith: (t: CloudProjectTemplate[]) => utils.rerender(ui(t)), onStarted, onCreated, onClose };
  }

  it('a chosen template that leaves the list (the page reloaded) falls back to Empty project: what is checked is what is sent', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    const d = renderDialog(fake, makeTemplates());
    const dlg = screen.getByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'hello');
    await user.click(within(dlg).getByRole('radio', { name: 'Synth starter' }));
    d.rerenderWith(makeTemplates().filter((t) => t.id !== 'synth-starter'));
    expect(within(dlg).getByRole('radio', { name: 'Empty project' })).toBeChecked();
    expect(within(dlg).queryByText(TEMPLATE_COPY_TEXT)).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'hello' });
    expect(d.onStarted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'create' }), 'hello');
    expect(d.onClose).toHaveBeenCalled();
  });

  it('done → onCreated(project, slug) and close; Hide → onStarted(latest operation, slug), and the dialog stops polling', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    let d = renderDialog(fake, makeTemplates());
    let dlg = screen.getByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'hello');
    await user.click(within(dlg).getByRole('radio', { name: 'haluworld' }));
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(d.onCreated).toHaveBeenCalledWith(expect.objectContaining({ slug: 'hello', url: 'https://halugraph.com/alice/hello/' }), 'hello'));
    expect(d.onClose).toHaveBeenCalledTimes(1);
    expect(d.onStarted).not.toHaveBeenCalled();
    d.unmount();

    fake.opPolls = HOLD;
    d = renderDialog(fake, makeTemplates());
    dlg = screen.getByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'again');
    await user.click(within(dlg).getByRole('radio', { name: 'haluworld' }));
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(within(dlg).getByRole('status')).toHaveTextContent('Downloading'));
    await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
    expect(d.onStarted).toHaveBeenCalledWith(expect.objectContaining({ state: 'running', template: 'haluworld', progress: 'Downloading the template “haluworld”…' }), 'again');
    expect(d.onClose).toHaveBeenCalledTimes(1);
    const calls = fake.api.operation.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.api.operation.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    expect(d.onCreated).not.toHaveBeenCalled();
  });
});

/** *(spec §13.7 Preview access, Dashboard and documentation)* Previews open only for their owner. */
describe('PreviewDialog — only you', () => {
  function renderDialog(project = makeProject('my-synth', { running: true }), publishing = false) {
    const fake = makeFakeCloud();
    const env = makeTestEnv(fake);
    const onRotated = vi.fn();
    render(
      <ThemeModeProvider initial="light">
        <DashEnvProvider env={env}>
          <ToastProvider>
            <PreviewDialog project={project} publishing={publishing} onClose={vi.fn()} onRotated={onRotated} />
          </ToastProvider>
        </DashEnvProvider>
      </ThemeModeProvider>,
    );
    return { fake, env, onRotated, dlg: screen.getByRole('dialog', { name: `Preview link of ${project.slug}` }) };
  }

  it("says the spec's sentence: only you, signed in (a phone signs in first); nothing says anyone with the link", () => {
    expect(PREVIEW_LINK_TEXT).toBe(
      "Only you can open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first). It shows the project's builds while the project is running.",
    );
    const { dlg } = renderDialog();
    expect(dlg).toHaveTextContent(PREVIEW_LINK_TEXT);
    expect(dlg.textContent).not.toMatch(/anyone|everyone|share/i);
  });

  it('says nothing about publishing while the site has no publish domain', () => {
    const { dlg } = renderDialog();
    expect(dlg.textContent).not.toMatch(/publish/i);
  });

  it('with a publish domain it adds the way to show an app to other people (spec §13.7)', () => {
    expect(PUBLISH_INSTEAD_TEXT).toBe('To show an app to other people, publish it.');
    const { dlg } = renderDialog(makeProject('my-synth', { running: true }), true);
    expect(dlg).toHaveTextContent(`${PREVIEW_LINK_TEXT} ${PUBLISH_INSTEAD_TEXT}`);
  });

  it('the asleep notice is unchanged for a project that is not running', () => {
    const { dlg } = renderDialog(makeProject('my-synth', { running: false }));
    expect(dlg).toHaveTextContent('The project is not running: the link answers “this preview is asleep” until you open the project.');
  });

  it('Copy and Open still use previewBaseUrl', async () => {
    const user = userEvent.setup();
    const project = makeProject('my-synth', { running: true });
    const { dlg, env } = renderDialog(project);
    expect(within(dlg).getByRole('textbox', { name: 'Preview link' })).toHaveValue(project.previewBaseUrl);
    expect(within(dlg).getByRole('link', { name: 'Open' })).toHaveAttribute('href', project.previewBaseUrl);
    await user.click(within(dlg).getByRole('button', { name: 'Copy link' }));
    expect(env.copied).toEqual([project.previewBaseUrl]);
  });

  it("the rotate confirmation says the spec's sentence (open tabs too; the Preview panel follows the new link)", async () => {
    expect(ROTATE_PREVIEW_TEXT).toBe('The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.');
    const user = userEvent.setup();
    const { dlg, fake, onRotated } = renderDialog();
    await user.click(within(dlg).getByRole('button', { name: 'Rotate link…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Rotate the preview link?' });
    expect(confirm).toHaveTextContent(ROTATE_PREVIEW_TEXT);
    expect(confirm.textContent).not.toMatch(/everyone|anyone/i);
    await user.click(within(confirm).getByRole('button', { name: 'Rotate' }));
    expect(fake.api.rotatePreview).toHaveBeenCalledWith('my-synth');
    await waitFor(() => expect(onRotated).toHaveBeenCalled());
  });
});
