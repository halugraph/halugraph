/**
 * The tab of an atto program or of one function of it (docs/spec.md §15.4): follows the file, says why there is nothing to draw, and gives the
 * drawing (`view/AttoView.tsx`) what it shows. Nothing here changes a file.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, Box, Button, CircularProgress, Typography } from '@mui/material';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import { ATTO_LIMITS, type AttoFileState } from '../../../shared/atto/contract';
import type { AttoViewActions } from '../../../shared/atto/viewContract';
import { editorId } from '../../layout/panelIds';
import { attoDoc, attoTabState, markAttoSeen, openAttoTab, rememberAttoFn, setAttoView, setAttoVisible, tryAttoAgain, useAtto, type AttoDoc } from '../../state/atto';
import { attoTitle, isExample, parseAttoTab } from '../../state/attoNames';
import { useView } from '../../state/view';
import { getDockApi, onEditorOpened, workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { mayTakeFocus } from '../nodetype/useFocusOnActivate';
import { attoGoUp, openAttoFunction, openAttoProgram } from './attoPath';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { AttoView } from './view/AttoView';

function Notice({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <Box data-testid="atto-notice" sx={{ height: '100%', display: 'grid', placeItems: 'center', p: 3, bgcolor: 'hlg.editor', overflow: 'auto' }}>
      <Box sx={{ textAlign: 'center', maxWidth: 440 }}>
        <AccountTreeOutlined sx={{ fontSize: 40, color: 'text.disabled', mb: 1 }} />
        <Typography variant="h6" component="h2" sx={{ mb: 0.5 }}>
          {title}
        </Typography>
        <Typography variant="body2" component="div" sx={{ color: 'text.secondary', mb: 2, overflowWrap: 'anywhere' }}>
          {children}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, justifyContent: 'center', flexWrap: 'wrap' }}>{actions}</Box>
      </Box>
    </Box>
  );
}

const Mono = ({ children }: { children: ReactNode }) => (
  <Box component="span" sx={{ fontFamily: monoFont }}>
    {children}
  </Box>
);

const REFUSED: Record<NonNullable<AttoDoc['refused']>, string> = {
  large: `is larger than ${ATTO_LIMITS.fileBytes / 1024} KB. Larger programs are not read.`,
  'not-text': 'is not a text file.',
  unreadable: 'cannot be read. It may be a folder, a link that leads out of the project, or closed to this program.',
};

/** A file without a drawing: it does not start as an atto file, or the checker gave nothing at all. */
function TextOnly({ file, onAgain }: { file: AttoFileState; onAgain(): void }) {
  const { stopped, report } = file;
  return (
    <Box data-testid="atto-text-only" sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: 'hlg.editor' }}>
      <Alert
        severity={stopped ? 'warning' : 'error'}
        sx={{ borderRadius: 0, flex: 'none' }}
        action={
          stopped && (
            <Button color="inherit" size="small" onClick={onAgain}>
              Try again
            </Button>
          )
        }
      >
        {stopped
          ? `${stopped === 'time' ? 'Reading this program took too long and was stopped.' : 'The checker broke down. This is a fault of the checker, not of the program.'} Here is its text.`
          : report
            ? 'This is not an atto program'
            : 'Finding out what this file is…'}
        {!stopped && report?.errors[0] && (
          <>
            {': '}
            {report.errors[0].text.split('`').map((t, i) => (i % 2 ? <Mono key={i}>{t}</Mono> : t))}.
          </>
        )}
      </Alert>
      <Box component="pre" tabIndex={0} aria-label="Text of the file" sx={{ m: 0, p: 2, flex: 1, minHeight: 0, overflow: 'auto', fontFamily: monoFont, fontSize: 12.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {file.text}
      </Box>
    </Box>
  );
}

/** Counts up whenever the tab wants the keyboard in the drawing: it opened, came to the front, or was opened again. */
function useFocusRequest(panelId: string, root: { current: HTMLElement | null }): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let frame = 0;
    const ask = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (mayTakeFocus(root.current, { keepTextFields: true })) setCount((n) => n + 1);
      });
    };
    const offOpened = onEditorOpened(panelId, ask);
    const panel = getDockApi()?.getPanel(panelId);
    if (!panel || panel.api.isActive) ask();
    const sub = panel?.api.onDidActiveChange((e) => e.isActive && ask());
    return () => {
      cancelAnimationFrame(frame);
      sub?.dispose();
      offOpened();
    };
  }, [panelId, root]);
  return count;
}

/** `name`: what stands after `atto:` in the panel's id. */
export function AttoEditor({ name }: { name: string }) {
  const { file, fn } = parseAttoTab(name);
  const root = useRef<HTMLDivElement>(null);
  const phone = useView((s) => s.form === 'phone');
  const doc = useAtto((s) => attoDoc(s, file));
  const { view, path, fnKey } = useAtto((s) => attoTabState(s, name));
  const focusRequest = useFocusRequest(editorId('atto', name), root);

  useEffect(() => {
    const close = openAttoTab(name);
    const panel = getDockApi()?.getPanel(editorId('atto', name));
    setAttoVisible(name, panel?.api.isVisible ?? true);
    const sub = panel?.api.onDidVisibilityChange((e) => setAttoVisible(name, e.isVisible));
    return () => {
      sub?.dispose();
      close();
    };
  }, [name]);

  const functions = doc.file?.shape.functions;
  // by its name; a function that got another name is still the same one
  const shown = fn === null ? undefined : (functions?.find((f) => f.name === fn) ?? functions?.find((f) => f.key === fnKey));
  const shownKey = shown?.key;
  useEffect(() => {
    if (shownKey !== undefined) rememberAttoFn(name, shownKey);
  }, [name, shownKey]);

  const actions = useMemo<AttoViewActions>(
    () => ({
      openFunction: (key, use, way) => openAttoFunction(file, key, use, way),
      openProgram: (to) => openAttoProgram(file, to),
      goUp: () => attoGoUp(name),
      markSeen: () => markAttoSeen(file),
      tryAgain: () => tryAttoAgain(file),
    }),
    [file, name],
  );

  const close = (
    <Button variant="outlined" onClick={() => workbench.closeEditor('atto', name)}>
      Close
    </Button>
  );
  const again = (
    <Button variant="outlined" onClick={actions.tryAgain}>
      Try again
    </Button>
  );
  const where = isExample(file) ? attoTitle(file) : `atto/${file}.atto`;

  let content: ReactNode;
  if (doc.state === 'missing')
    content = (
      <Notice title="Program not found" actions={close}>
        {isExample(file) ? (
          <>
            There is no example <Mono>{where}</Mono>.
          </>
        ) : (
          <>
            <Mono>{where}</Mono> does not exist. It may have been deleted or renamed. If the file comes back, it shows here again.
          </>
        )}
      </Notice>
    );
  else if (doc.state === 'refused')
    content = (
      <Notice title="This file is not shown" actions={close}>
        <Mono>{where}</Mono> {REFUSED[doc.refused ?? 'unreadable']}
      </Notice>
    );
  else if (!doc.file)
    content =
      doc.state === 'failed' ? (
        <Notice title="The program could not be read" actions={again}>
          <Mono>{where}</Mono> did not arrive. It is read again when the connection is back.
        </Notice>
      ) : (
        <Box sx={{ height: '100%', display: 'grid', placeItems: 'center' }}>
          <CircularProgress size={22} aria-label="Loading program" />
        </Box>
      );
  else if (doc.file.shape.unit === '') content = <TextOnly file={doc.file} onAgain={actions.tryAgain} />;
  else if (fn !== null && shownKey === undefined)
    content = (
      <Notice
        title="Function not found"
        actions={
          <Button variant="outlined" onClick={() => openAttoProgram(file)}>
            Open the program
          </Button>
        }
      >
        <Mono>{where}</Mono> has no function <Mono>{fn}</Mono> now. If it comes back, it shows here again.
      </Notice>
    );
  else
    content = (
      // a version that the drawing cannot show does not keep the next one away
      <ErrorBoundary label="Drawing" resetKey={doc.file.info.version}>
        <AttoView file={doc.file} fn={shownKey ?? null} path={path} view={view} onView={(patch) => setAttoView(name, patch)} actions={actions} phone={phone} focusRequest={focusRequest} />
      </ErrorBoundary>
    );

  return (
    <Box ref={root} data-tour={`atto:${name}`} data-state={doc.state} sx={{ height: '100%', overflow: 'hidden', bgcolor: 'hlg.editor' }}>
      {content}
    </Box>
  );
}
