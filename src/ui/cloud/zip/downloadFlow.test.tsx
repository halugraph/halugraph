/**
 * *(M7, zip; spec §13.15 Download .zip, step 1–3)* File → Download project as .zip… on a hosted page: unsaved edits
 * first (Push's three-button question), refused after the session ended, the slug from the page (never
 * `hosted.project`), the dialog's check and mint through the gateway client, the link followed as a browser download
 * (no `fetch` of the `.zip`, no Blob URL), and the info toast.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { __resetCommandsForTests, registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { makeHosted, makeProject, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { reportSessionEnd, resetCloudSessionForTests } from '../session';
import { closeZipDownload, downloadProjectZip, setZipClientForTests, useZipDownload, type ZipFlowClient } from './downloadFlow';
import { ZIP_TEXT } from './text';
import ZipDownloadHost from './ZipDownloadHost';

const initial = useStore.getState();
const URL_OK = '/_/api/downloads/AbC-_0123456789abcdefghijABCDEFGHIJ0123456';

function fakeClient(): ZipFlowClient & { checks: string[]; mints: [string, boolean][] } {
  const c = {
    checks: [] as string[],
    mints: [] as [string, boolean][],
    downloadCheck: vi.fn(async (slug: string) => {
      c.checks.push(slug);
      return { file: `${slug}-20261002-1200.zip`, tree: { entries: 3, bytes: 1000 }, history: { entries: 2, bytes: 500 }, limits: { entries: 200_000, bytes: 2_000_000_000 } };
    }),
    download: vi.fn(async (slug: string, req: { history: boolean }) => {
      c.mints.push([slug, req.history]);
      return { url: URL_OK, file: `${slug}-20261002-1200.zip` };
    }),
  };
  return c;
}

let dirty = false;
let saves = 0;
let saveCleans = true;

beforeEach(() => {
  __resetCommandsForTests();
  resetUiForTests();
  resetCloudSessionForTests();
  closeZipDownload();
  useZipDownload.setState({ open: false, slug: null, key: 0 });
  dirty = false;
  saves = 0;
  saveCleans = true;
  useStore.setState(
    {
      ...initial,
      server: makeServerState({ project: makeProject({ hosted: makeHosted({ project: 'not-this-one' }) }) }),
      isDirty: () => dirty,
      flushPendingEdits: () => {},
    },
    true,
  );
  registerCommand({
    id: 'file.save',
    title: 'Save',
    category: 'File',
    run: () => {
      saves++;
      if (saveCleans) dirty = false;
    },
  });
  window.history.replaceState(null, '', '/skmp/my-synth/');
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  setZipClientForTests(null);
  vi.restoreAllMocks();
});

function renderHost() {
  return render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <ZipDownloadHost />
    </ThemeProvider>,
  );
}

async function answerNextDialog(action: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  expect(d.title).toBe(ZIP_TEXT.projectTitle);
  expect(d.markdown).toBe(ZIP_TEXT.unsaved);
  expect(d.actions).toEqual(['Cancel', 'Download saved files', 'Save and download']);
  useUi.getState().resolveLocalDialog(d.id, { action });
}

describe('downloadProjectZip', () => {
  it('saved: opens the dialog for the page’s project (never hosted.project), checks, mints and follows the link', async () => {
    const client = fakeClient();
    setZipClientForTests(client);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const blob = vi.fn();
    const created = URL.createObjectURL;
    URL.createObjectURL = blob;
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.href);
    });
    const user = userEvent.setup();
    try {
      renderHost();
      await act(() => downloadProjectZip());
      const dlg = await screen.findByTestId('zip-download-dialog');
      expect(within(dlg).getByRole('dialog', { name: ZIP_TEXT.projectTitle })).toBeInTheDocument();
      await waitFor(() => expect(dlg).toHaveAttribute('data-state', 'ready'));
      expect(client.checks).toEqual(['my-synth']);
      await user.click(within(dlg).getByTestId('zip-download-button'));
      await waitFor(() => expect(screen.queryByTestId('zip-download-dialog')).toBeNull());
      expect(client.mints).toEqual([['my-synth', true]]);
      expect(clicked).toEqual([`${window.location.origin}${URL_OK}`]);
      expect(useUi.getState().notifications.map((n) => [n.message, n.level])).toContainEqual(['Downloading my-synth-20261002-1200.zip — your browser saves it.', 'info']);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(blob).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = created;
    }
  });

  it('unsaved: Cancel does nothing', async () => {
    const client = fakeClient();
    setZipClientForTests(client);
    dirty = true;
    const run = downloadProjectZip();
    await answerNextDialog('Cancel');
    await run;
    expect(useZipDownload.getState().open).toBe(false);
    expect(saves).toBe(0);
    expect(client.checks).toEqual([]);
  });

  it('unsaved: Download saved files opens the dialog without saving', async () => {
    setZipClientForTests(fakeClient());
    dirty = true;
    const run = downloadProjectZip();
    await answerNextDialog('Download saved files');
    await run;
    expect(saves).toBe(0);
    expect(useZipDownload.getState()).toMatchObject({ open: true, slug: 'my-synth' });
  });

  it('unsaved: Save and download saves first, and stops when something is still unsaved', async () => {
    setZipClientForTests(fakeClient());
    dirty = true;
    let run = downloadProjectZip();
    await answerNextDialog('Save and download');
    await run;
    expect(saves).toBe(1);
    expect(useZipDownload.getState().open).toBe(true);

    closeZipDownload();
    dirty = true;
    saveCleans = false;
    run = downloadProjectZip();
    await answerNextDialog('Save and download');
    await run;
    expect(saves).toBe(2);
    expect(useZipDownload.getState().open).toBe(false);
  });

  it('refused after the session ended (the session dialog shows again), and off a project page', async () => {
    const client = fakeClient();
    setZipClientForTests(client);
    reportSessionEnd('signed-out');
    await downloadProjectZip();
    expect(useZipDownload.getState().open).toBe(false);
    resetCloudSessionForTests();

    window.history.replaceState(null, '', '/skmp/');
    await downloadProjectZip();
    expect(useZipDownload.getState().open).toBe(false);
    expect(useUi.getState().notifications.map((n) => n.message)).toContain(ZIP_TEXT.noProject);
    expect(client.checks).toEqual([]);
  });

  it('each opening checks again (a new dialog per open)', async () => {
    const client = fakeClient();
    setZipClientForTests(client);
    renderHost();
    await act(() => downloadProjectZip());
    await waitFor(() => expect(screen.getByTestId('zip-download-dialog')).toHaveAttribute('data-state', 'ready'));
    act(() => closeZipDownload());
    await act(() => downloadProjectZip());
    await waitFor(() => expect(client.checks).toEqual(['my-synth', 'my-synth']));
  });
});
