/**
 * New project → **Start from** (spec §13.8 New project from a template; *(M7, zip)* spec §13.15 New project from a .zip):
 * the dialog's choice, the progress while the workspace clones the template or unpacks the `.zip`, **Hide**, the
 * gateway's errors, keyboard and screen-reader access. *(spec §13.7
 * Preview access)* The words of the Preview link dialog and its rotate confirmation. The rest of the project dialogs
 * is covered through the whole page in DashboardPage.test.tsx.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CloudProjectTemplate } from '../shared/cloudApi';
import { CloudApiError } from './api';
import { DashboardPage } from './DashboardPage';
import { DashEnvProvider, type DashEnv } from './env';
import {
  EMPTY_PROJECT_TEXT,
  HIDE_AFTER_UPLOAD_TEXT,
  NewProjectDialog,
  PREVIEW_LINK_TEXT,
  PUBLISH_INSTEAD_TEXT,
  PreviewDialog,
  ROTATE_PREVIEW_TEXT,
  TEMPLATE_COPY_TEXT,
  TEMPLATE_DESCRIPTION_HELP,
  UPLOAD_CHOICE,
  UPLOAD_TRUST_TEXT,
  UPLOAD_ZIP_TEXT,
  ZIP_KEEP_HELP,
  zipFileProblem,
} from './ProjectDialogs';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider, useToast } from './toast';
import { zipSpan, zipWarningText } from '../shared/zipText';
import { FEATURED_TEXT } from '../shared/featured';
import { SITE_TEXT } from './ProjectDialogs';
import { FEATURED_URL, PUBLISH_DOMAIN, makeFakeCloud, makeMe, makeProject, makePublishedMe, makeSite, makeTemplates, makeTestEnv, syncProjectSites, TEMPLATE_UNAVAILABLE, type FakeCloud } from './test/fakeCloud';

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

describe('New project → Start from (spec §13.8)', () => {
  it('without templates Start from still lists Empty project (checked) and Upload a .zip — Empty project creates as before', async () => {
    for (const me of [makeMe(), makeMe({ projectTemplates: [] })]) {
      const fake = makeFakeCloud({ me });
      const user = userEvent.setup();
      const { unmount } = renderPage(fake);
      await loaded();
      const dlg = await startDialog(user, 'drums');
      const group = within(dlg).getByRole('radiogroup', { name: 'Start from' });
      expect(within(group).getAllByRole('radio').map((r) => r.getAttribute('value'))).toEqual(['', UPLOAD_CHOICE]);
      expect(within(group).getByRole('radio', { name: 'Empty project' })).toBeChecked();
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
    const group = within(dlg).getByRole('radiogroup', { name: 'Start from' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['', 'haluworld', 'synth-starter', UPLOAD_CHOICE]);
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
// *(M7, zip; spec §13.15 New project from a .zip)*
describe('New project → Start from → Upload a .zip (spec §13.15)', () => {
  const MiB = 2 ** 20;
  function zipFile(name: string, size = 1234, type = 'application/zip'): File {
    const f = new File(['PK'], name, { type });
    Object.defineProperty(f, 'size', { value: size });
    return f;
  }
  /** Open New project, choose Upload a .zip and pick `file` (the name field left as `slug`). */
  async function startUpload(user: ReturnType<typeof userEvent.setup>, file: File | null, slug = '') {
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    if (slug) await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), slug);
    await user.click(within(dlg).getByRole('radio', { name: 'Upload a .zip' }));
    if (file) fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [file] } });
    return dlg;
  }

  it('Upload a .zip is the last choice, described by the trust sentence; Choose .zip… takes .zip files', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, null);
    const radio = within(dlg).getByRole('radio', { name: 'Upload a .zip' });
    expect(radio).toBeChecked();
    expect(radio).toHaveAccessibleDescription(UPLOAD_ZIP_TEXT);
    expect(UPLOAD_ZIP_TEXT).toContain('upload only a .zip you trust');
    const input = within(dlg).getByTestId('zip-file');
    expect(input).toHaveAttribute('type', 'file');
    expect(input).toHaveAttribute('accept', '.zip,application/zip');
    expect(within(dlg).getByText('Choose .zip…')).toBeInTheDocument();
    // nothing chosen yet: Create waits
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'x');
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeDisabled();
    // the Title and Description keep the .zip's when empty
    expect(within(dlg).getAllByText(new RegExp(ZIP_KEEP_HELP.replace('.', '\\.'))).length).toBeGreaterThanOrEqual(2);
  });

  it('(C-F7) choosing Upload a .zip shows its trust sentence under the list (the list scrolls: the description may be cut off), as a template shows its copy note', async () => {
    const fake = withTemplates();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    expect(within(dlg).queryByTestId('upload-trust')).toBeNull();
    await user.click(within(dlg).getByRole('radio', { name: 'Upload a .zip' }));
    const note = within(dlg).getByTestId('upload-trust');
    expect(note).toHaveTextContent(UPLOAD_TRUST_TEXT);
    expect(UPLOAD_ZIP_TEXT.endsWith(UPLOAD_TRUST_TEXT)).toBe(true);
    expect(UPLOAD_TRUST_TEXT).toContain('upload only a .zip you trust');
    // outside the scroll box: never cut off by it
    expect(note.closest('[role="radiogroup"]')).toBeNull();
    expect(within(dlg).queryByText(TEMPLATE_COPY_TEXT)).toBeNull();
    await user.click(within(dlg).getByRole('radio', { name: 'Empty project' }));
    expect(within(dlg).queryByTestId('upload-trust')).toBeNull();
  });

  it('refused at once: a file over the limit (MiB, rounded up) and a name not ending in .zip', async () => {
    expect(zipFileProblem(zipFile('big.zip', 120.25 * MiB), 95 * MiB)).toBe('This file is 120.3 MB; an upload can be at most 95 MB.');
    expect(zipFileProblem(zipFile('a.ZIP', 95 * MiB), 95 * MiB)).toBeNull();
    expect(zipFileProblem(zipFile('a.zip', 95 * MiB + 1), 95 * MiB)).toBe('This file is 95.1 MB; an upload can be at most 95 MB.');
    expect(zipFileProblem(zipFile('a.tar.gz'), 95 * MiB)).toBe('Choose a .zip file.');
    expect(zipFileProblem(zipFile('a.zip', 0), 95 * MiB)).toBe('This file is empty.');
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('big.zip', 120.25 * MiB), 'big');
    expect(within(dlg).getByTestId('zip-file-problem')).toHaveTextContent('This file is 120.3 MB; an upload can be at most 95 MB.');
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeDisabled();
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [zipFile('notes.txt')] } });
    expect(within(dlg).getByTestId('zip-file-problem')).toHaveTextContent('Choose a .zip file.');
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeDisabled();
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [zipFile('ok.zip', 2 * MiB)] } });
    expect(within(dlg).queryByTestId('zip-file-problem')).toBeNull();
    expect(within(dlg).getByTestId('zip-file-name')).toHaveTextContent('ok.zip · 2 MB');
    expect(within(dlg).getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(fake.api.createProject).not.toHaveBeenCalled();
  });

  it('an empty Project name is filled from the file name (halugraph’s stem dropped; taken → -2; con → con-2)', async () => {
    const fake = makeFakeCloud({ me: makeMe({ projects: [makeProject('my-synth')] }) });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('my-synth-20261002-1200.zip'));
    const name = within(dlg).getByRole('textbox', { name: 'Project name' });
    expect(name).toHaveValue('my-synth-2');
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [zipFile('con.zip')] } });
    expect(name).toHaveValue('con-2');
    // a name the user typed is kept
    await user.clear(name);
    await user.type(name, 'mine');
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [zipFile('Drum Kit (1).zip')] } });
    expect(name).toHaveValue('mine');
    await user.clear(name);
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [zipFile('Drum Kit (1).zip')] } });
    expect(name).toHaveValue('drum-kit-1');
  });

  it('the phases: Starting your workspace… → Uploading <file>… 42 % (a determinate bar) → Unpacking and checking <file>…; Hide waits for the upload', async () => {
    const fake = makeFakeCloud();
    fake.opPolls = 3;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let progress!: (loaded: number, total: number) => void;
    fake.state.uploadHook = async (onProgress) => {
      progress = onProgress;
      await held;
    };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const rec = recordTexts('[data-testid="new-project-progress"]');
    const dlg = await startUpload(user, zipFile('song.zip', 3 * MiB), 'song');
    await user.type(within(dlg).getByRole('textbox', { name: 'Title (optional)' }), 'Song');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'song', name: 'Song', upload: { file: 'song.zip', bytes: 3 * MiB } });
    await waitFor(() => expect(within(dlg).getByTestId('new-project-progress')).toHaveAttribute('data-phase', 'uploading'));
    const hide = within(dlg).getByRole('button', { name: 'Hide' });
    expect(hide).toBeDisabled();
    expect(within(dlg).getByText(HIDE_AFTER_UPLOAD_TEXT)).toBeInTheDocument();
    expect(HIDE_AFTER_UPLOAD_TEXT).toBe('Hide when the upload is done');
    expect(hide).toHaveAccessibleDescription(/Hide when the upload is done/);
    act(() => progress(42, 100));
    await waitFor(() => expect(within(dlg).getByTestId('new-project-progress')).toHaveTextContent('Uploading song.zip… 42 %'));
    expect(within(dlg).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '42');
    // Escape does not hide it either
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'New project' })).toBe(dlg);
    act(() => release());
    await waitFor(() => expect(within(dlg).getByTestId('new-project-progress')).toHaveAttribute('data-phase', 'unpacking'));
    expect(within(dlg).getByRole('button', { name: 'Hide' })).toBeEnabled();
    expect(within(dlg).getByRole('button', { name: 'Hide' })).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    rec.stop();
    const texts = rec.texts();
    expect(texts[0]).toMatch(/^Starting your workspace…/);
    expect(texts.some((t) => t.startsWith(`Uploading song.zip… 42 %${HIDE_AFTER_UPLOAD_TEXT}`))).toBe(true);
    expect(texts.some((t) => t.startsWith('Unpacking and checking song.zip…'))).toBe(true);
    expect(await screen.findByTestId('toast')).toHaveTextContent('Created song');
  });

  it("a failure shows the gateway's message and hint; the fields and the file stay; Create tries again", async () => {
    const fake = makeFakeCloud();
    fake.state.uploadOutcome = { code: 'not-a-project', message: 'the .zip holds no halugraph project (there is no .hlg file at its top or in its one top-level folder)', hint: 'A halugraph project has a .hlg file at its top.' };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('song.zip'), 'song');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(within(dlg).getByRole('alert')).toHaveTextContent('the .zip holds no halugraph project'));
    expect(within(dlg).getByRole('alert')).toHaveTextContent('A halugraph project has a .hlg file at its top.');
    expect(within(dlg).getByRole('textbox', { name: 'Project name' })).toHaveValue('song');
    expect(within(dlg).getByTestId('zip-file-name')).toHaveTextContent('song.zip');
    fake.state.uploadOutcome = null;
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(fake.api.createProject).toHaveBeenCalledTimes(2);
    expect(fake.api.uploadZip).toHaveBeenCalledTimes(2);
  });

  it('a refused create (busy, 413) is said in the dialog before a byte is sent', async () => {
    const fake = makeFakeCloud();
    fake.failNext('createProject', new CloudApiError(409, 'another new project from a template or a .zip is still being made — wait for it to finish', undefined, 'busy'));
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('song.zip'), 'song');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(within(dlg).getByRole('alert')).toHaveTextContent('another new project from a template or a .zip is still being made'));
    expect(fake.api.uploadZip).not.toHaveBeenCalled();
  });

  it('done with warnings: the dialog stays with "Created <slug>", the warnings, Open and Close', async () => {
    const fake = makeFakeCloud();
    fake.state.uploadWarnings = [
      "2 agent files differ from halugraph's own: .claude/settings.json, .mcp.json. They decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip came from.",
      '3 files the .zip’s .gitignore ignores (or under node_modules) were not unpacked.',
    ];
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('song.zip'), 'song');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    const done = await within(dlg).findByTestId('new-project-done');
    expect(done).toHaveTextContent('Created song');
    const items = within(done).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual(fake.state.uploadWarnings);
    expect(within(dlg).getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://halugraph.com/alice/song/');
    expect(within(dlg).queryByRole('button', { name: 'Create' })).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(screen.getAllByTestId('project-row').map((r) => r.getAttribute('data-slug'))).toContain('song');
  });
  it('hidden after the upload, done with warnings: the toast counts them and the Projects card keeps them (paths as spans) until closed', async () => {
    const fake = makeFakeCloud();
    fake.opPolls = HOLD;
    fake.state.uploadWarnings = [
      zipWarningText({ rule: 'agent-files', paths: ['.claude/settings.json', '.mcp.json'] }),
      zipWarningText({ rule: 'windows-name', path: 'con.txt', why: 'reserved' }),
    ];
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await startUpload(user, zipFile('song.zip'), 'song');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(within(dlg).getByTestId('new-project-progress')).toHaveAttribute('data-phase', 'unpacking'));
    await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(await screen.findByTestId('running-op')).toHaveTextContent('Creating song');
    act(() => {
      fake.opPolls = 1;
    });
    const toast = await screen.findByTestId('toast', {}, { timeout: 3000 });
    expect(toast).toHaveTextContent('Created song with 2 warnings — see Projects');
    expect(within(toast).getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://halugraph.com/alice/song/');
    const card = await screen.findByTestId('op-warnings');
    expect(screen.queryByTestId('running-op')).toBeNull();
    expect(within(screen.getByTestId('projects')).getByTestId('op-warnings')).toBe(card);
    expect(card).toHaveTextContent('Created song');
    const items = within(card).getAllByRole('listitem');
    expect(items.map((i) => i.textContent)).toEqual(fake.state.uploadWarnings.map((w) => w.replace(/[\u2068\u2069]/g, '')));
    expect(items.map((i) => [...i.querySelectorAll('code')].map((c) => c.textContent))).toEqual([['.claude/settings.json', '.mcp.json'], ['con.txt']]);
    // the page's next loads keep them; Close removes them
    await waitFor(() => expect(row('song')).toBeTruthy());
    expect(screen.getByTestId('op-warnings')).toBe(card);
    await user.click(within(card).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('op-warnings')).toBeNull());
  });

  it('hidden after the upload, done with one warning: "1 warning"; without warnings: "Created <slug>" and nothing stays in the card', async () => {
    for (const warnings of [[zipWarningText({ rule: 'history-empty' })], []]) {
      const fake = makeFakeCloud();
      fake.opPolls = HOLD;
      fake.state.uploadWarnings = warnings;
      const user = userEvent.setup();
      const { unmount } = renderPage(fake);
      await loaded();
      const dlg = await startUpload(user, zipFile('song.zip'), 'song');
      await user.click(within(dlg).getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(within(dlg).getByTestId('new-project-progress')).toHaveAttribute('data-phase', 'unpacking'));
      await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
      // the dialog gone for good: while it closes, MUI hides the rest of the page from role queries (aria-hidden)
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
      await screen.findByTestId('running-op');
      act(() => {
        fake.opPolls = 1;
      });
      const toast = await screen.findByTestId('toast', {}, { timeout: 3000 });
      await waitFor(() => expect(screen.queryByTestId('running-op')).toBeNull());
      if (warnings.length > 0) {
        expect(toast).toHaveTextContent('Created song with 1 warning — see Projects');
        expect(within(screen.getByTestId('op-warnings')).getAllByRole('listitem').map((i) => i.textContent)).toEqual(warnings);
      } else {
        expect(toast).toHaveTextContent('Created song');
        expect(toast).not.toHaveTextContent(/warning/);
        expect(screen.queryByTestId('op-warnings')).toBeNull();
      }
      unmount();
    }
  });
});

describe('(C-F4) the gateway\'s sentences with paths (spec §13.15 What the user reads)', () => {
  const MiB = 2 ** 20;
  const ISOLATES = /[\u2068\u2069]/;
  const codes = (el: HTMLElement) => [...el.querySelectorAll('code')].map((c) => c.textContent);
  async function upload(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'song');
    await user.click(within(dlg).getByRole('radio', { name: 'Upload a .zip' }));
    const f = new File(['PK'], 'song.zip', { type: 'application/zip' });
    Object.defineProperty(f, 'size', { value: MiB });
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [f] } });
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    return dlg;
  }

  it('a failure: each path of the message and the hint is one monospace span (code), the isolates dropped', async () => {
    const fake = makeFakeCloud();
    fake.state.uploadOutcome = {
      code: 'zip-invalid',
      message: `the .zip has a symbolic link halugraph does not unpack: ${zipSpan('notes/a b')} → ${zipSpan('../../etc/passwd')} (it points outside the project)`,
      hint: `Remove ${zipSpan('notes/a b')} from the .zip.`,
    };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await upload(user);
    const alert = await within(dlg).findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('does not unpack'));
    expect(codes(alert)).toEqual(['notes/a b', '../../etc/passwd', 'notes/a b']);
    expect(alert.textContent).not.toMatch(ISOLATES);
    expect(alert.textContent).toContain('does not unpack: notes/a b → ../../etc/passwd (it points outside the project)');
    for (const c of alert.querySelectorAll('code')) expect(getComputedStyle(c).fontFamily).toMatch(/mono/i);
  });

  it('done with warnings: each path of a warning is one monospace span, the isolates dropped', async () => {
    const fake = makeFakeCloud();
    fake.state.uploadWarnings = [
      zipWarningText({ rule: 'windows-name', path: 'con.txt', why: 'reserved' }),
      zipWarningText({ rule: 'case-collision', path: 'Read.md', path2: 'read.md' }),
    ];
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await upload(user);
    const done = await within(dlg).findByTestId('new-project-done');
    const items = within(done).getAllByRole('listitem');
    expect(items.map(codes)).toEqual([['con.txt'], ['Read.md', 'read.md']]);
    for (const i of items) expect(i.textContent).not.toMatch(ISOLATES);
    expect(items[0].textContent).toBe(fake.state.uploadWarnings[0].replace(/[\u2068\u2069]/g, ''));
  });

  it('a toast (a hidden upload that failed) sets them the same way', async () => {
    function Shout() {
      const { toast } = useToast();
      return <button onClick={() => toast(`the .zip holds a git repository inside the project: ${zipSpan('sub/.git')}`, 'error', { hint: `Remove ${zipSpan('sub/.git')} from the .zip.` })}>shout</button>;
    }
    const user = userEvent.setup();
    render(
      <ThemeModeProvider initial="light">
        <ToastProvider>
          <Shout />
        </ToastProvider>
      </ThemeModeProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'shout' }));
    const t = await screen.findByTestId('toast');
    expect(codes(t)).toEqual(['sub/.git', 'sub/.git']);
    expect(t.textContent).not.toMatch(ISOLATES);
  });

  it('a sentence without a span renders as before (no code element)', async () => {
    const fake = makeFakeCloud();
    fake.state.uploadOutcome = { code: 'not-a-project', message: 'the .zip holds no halugraph project', hint: 'A halugraph project has a .hlg file at its top.' };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const dlg = await upload(user);
    const alert = await within(dlg).findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('the .zip holds no halugraph project'));
    expect(codes(alert)).toEqual([]);
  });
});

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

/**
 * *(featured, spec §13.16 UI: the dashboard)* The site dialog of a featured work, its unpublish confirmation and the trash
 * dialog add `FEATURED_TEXT`'s sentences; `SITE_TEXT` stays the project page's `PUBLISH_TEXT` (src/ui/cloud/publish.test.ts).
 */
describe('SiteDialog, unpublish and trash of a featured work (spec §13.16)', () => {
  const D = PUBLISH_DOMAIN;
  const featuredMe = (featured: NonNullable<ReturnType<typeof makeSite>['featured']>) => {
    const me = makePublishedMe();
    me.publish!.sites[0].featured = featured;
    me.publish!.sites.push(makeSite('ideas', { projectId: 'id-ideas' }));
    syncProjectSites(me);
    return me;
  };
  async function openSite(fake: FakeCloud, slug: string) {
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(row(slug)!).getByRole('button', { name: `More actions for ${slug}` }));
    await user.click(await screen.findByRole('menuitem', { name: 'Published site…' }));
    return { user, dlg: await screen.findByRole('dialog', { name: `Published site of ${slug}` }) };
  }

  it('shown: "Featured at <d>: …", the hero sentence, the text-card reason and what republishing and unpublishing do', async () => {
    const { dlg } = await openSite(makeFakeCloud({ me: featuredMe({ url: FEATURED_URL, hero: true, textCard: true }) }), 'my-synth');
    const facts = within(dlg).getByTestId('site-featured');
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteFeatured(D));
    expect(FEATURED_TEXT.siteFeatured(D)).toBe('Featured at halugraph.cc: an administrator pinned it to that page.');
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteHero);
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteTextCard);
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteRepublish(D));
    expect(facts).not.toHaveTextContent(FEATURED_TEXT.siteWaiting(D));
  });

  it('not the hero, with a picture: neither of those two sentences', async () => {
    const { dlg } = await openSite(makeFakeCloud({ me: featuredMe({ url: FEATURED_URL }) }), 'my-synth');
    const facts = within(dlg).getByTestId('site-featured');
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteFeatured(D));
    expect(facts).not.toHaveTextContent(FEATURED_TEXT.siteHero);
    expect(facts).not.toHaveTextContent('text card');
  });

  it('waiting: "Your new build waits for an administrator before <d> shows it again." — and nothing about being shown', async () => {
    const { dlg } = await openSite(makeFakeCloud({ me: featuredMe({ url: FEATURED_URL, waiting: true, textCard: true }) }), 'my-synth');
    const facts = within(dlg).getByTestId('site-featured');
    expect(facts).toHaveTextContent(FEATURED_TEXT.siteWaiting(D));
    expect(facts).not.toHaveTextContent(FEATURED_TEXT.siteFeatured(D));
    expect(facts).not.toHaveTextContent('text card');
  });

  it('a work that is not featured: no such facts', async () => {
    const { dlg } = await openSite(makeFakeCloud({ me: featuredMe({ url: FEATURED_URL }) }), 'ideas');
    expect(within(dlg).queryByTestId('site-featured')).toBeNull();
    expect(dlg).not.toHaveTextContent(`off ${D}`);
  });

  it('the unpublish confirmation adds that it is taken off <d> for good; not for a work that is not featured', async () => {
    const fake = makeFakeCloud({ me: featuredMe({ url: FEATURED_URL, waiting: true }) });
    const { user, dlg } = await openSite(fake, 'my-synth');
    await user.click(within(dlg).getByTestId('site-unpublish'));
    const confirm = await screen.findByRole('dialog', { name: 'Unpublish my-synth?' });
    expect(confirm).toHaveTextContent(`${SITE_TEXT.unpublish('https://alice.halugraph.cc/my-synth/')} ${FEATURED_TEXT.unpublish(D)}`);
    expect(FEATURED_TEXT.unpublish(D)).toBe("It is also taken off halugraph.cc, and publishing again doesn't bring it back.");
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Unpublish my-synth?' })).toBeNull());
    await user.click(within(dlg).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(within(row('ideas')!).getByRole('button', { name: 'More actions for ideas' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Published site…' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Published site of ideas' })).getByTestId('site-unpublish'));
    expect(await screen.findByRole('dialog', { name: 'Unpublish ideas?' })).not.toHaveTextContent(FEATURED_TEXT.unpublish(D));
  });

  it('the trash dialog of a featured work adds the same sentence; of another, not', async () => {
    const user = userEvent.setup();
    renderPage(makeFakeCloud({ me: featuredMe({ url: FEATURED_URL }) }));
    await loaded();
    await user.click(within(row('my-synth')!).getByRole('button', { name: 'More actions for my-synth' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to trash…' }));
    const dlg = await screen.findByRole('dialog', { name: 'Move my-synth to the trash' });
    expect(dlg).toHaveTextContent(`Its published site https://alice.halugraph.cc/my-synth/ is taken down. ${FEATURED_TEXT.unpublish(D)}`);
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(within(row('ideas')!).getByRole('button', { name: 'More actions for ideas' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to trash…' }));
    expect(await screen.findByRole('dialog', { name: 'Move ideas to the trash' })).not.toHaveTextContent(FEATURED_TEXT.unpublish(D));
  });

  it('SITE_TEXT holds none of the Featured works sentences (they are FEATURED_TEXT, shared with the project page)', () => {
    const all = JSON.stringify(Object.values(SITE_TEXT).map((v) => (typeof v === 'function' ? (v as (...a: unknown[]) => string)('A', ['B'], 'C') : v)));
    expect(all).not.toMatch(/administrator|Featured at|taken off/);
  });
});
