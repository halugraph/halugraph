import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Diagnostic, ProjectInfo } from '../shared/types';
import { compilePaths } from './compiles';
import {
  CLIENT,
  answerInstructions,
  cancelInstructions,
  compileInstructions,
  formatDiagnostic,
  formatDiagnosticList,
  helloInstructions,
  messageInstructions,
  shutdownInstructions,
  timeoutInstructions,
} from './instructions';

const ID = '20260928-181500';
const PREV = '20260928-170000';

function diag(i: number, severity: Diagnostic['severity'] = 'error', extra: Partial<Diagnostic> = {}): Diagnostic {
  return { id: `v:${i}`, severity, code: `code-${i}`, message: `problem ${i}`, source: 'validator', ...extra };
}

function compileText(extra: Partial<Parameters<typeof compileInstructions>[0]> = {}, url = 'http://127.0.0.1:4747/'): string {
  return compileInstructions(
    { compileId: ID, graph: 'synth/voice', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/`, ...extra },
    { url, root: '/home/artist/my synth' },
  );
}

describe('compile instructions', () => {
  it('names every command of the compile procedure with the concrete id and graph', () => {
    const text = compileText();
    expect(text).toContain(`${CLIENT} compile start ${ID}`);
    expect(text).toContain(`${CLIENT} graph synth/voice --resolved --compile ${ID}`);
    expect(text).toContain(`${CLIENT} compile progress ${ID}`);
    expect(text).toContain(`${CLIENT} compile done ${ID} --summary`);
    expect(text).toContain(`${CLIENT} compile done ${ID} --failed --summary`);
    expect(text).toContain(`${CLIENT} error`);
    expect(text).toContain(`--compile ${ID}`);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain('process/compile.md');
    expect(text).toContain('process/review.md');
  });

  it('leaves the app layout and language to process/compile.md (no hard-coded module extension)', () => {
    // the spec moved generated apps from JavaScript to TypeScript; the event text must not contradict compile.md
    const text = compileText();
    expect(text).toContain('src/nodes/<graph>/<nodeId>');
    expect(text).not.toMatch(/<nodeId>\.(js|ts)\b/);
    expect(text).toMatch(/type/i); // type / build errors are fixed before compile done
  });

  it('type-checks with tsc before the build, with the command process/compile.md gives (Step 8 before Step 9)', () => {
    const text = compileText();
    const p = compilePaths(ID);
    const tsc = `node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p ${p.app}`;
    expect(text).toContain(tsc);
    expect(text.indexOf(tsc)).toBeLessThan(text.indexOf('vite build'));
    const compileMd = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/project/process/compile.md'), 'utf8');
    expect(compileMd).toContain(tsc.replace(ID, '<id>'));
    expect(compileMd.indexOf('### Step 8 — Type-check')).toBeLessThan(compileMd.indexOf('### Step 9 — Build'));
  });

  it('names the compile paths', () => {
    const text = compileText();
    const p = compilePaths(ID);
    for (const rel of [p.input, p.app, p.build, p.plan, p.log]) expect(text).toContain(rel);
    expect(text).toContain(`${p.build}/index.html`);
  });

  it('includes the absolute preview URL and the latest URL', () => {
    const text = compileText();
    expect(text).toContain(`http://127.0.0.1:4747/preview/${ID}/`);
    expect(text).toContain('http://127.0.0.1:4747/preview/latest/');
  });

  it('uses the preview origin (previewBaseUrl) for the preview URLs when given', () => {
    const text = compileInstructions(
      { compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` },
      { url: 'http://127.0.0.1:4747/', previewBaseUrl: 'http://127.0.0.1:4748/preview/', root: '/r' },
    );
    expect(text).toContain(`http://127.0.0.1:4748/preview/${ID}/`);
    expect(text).toContain('http://127.0.0.1:4748/preview/latest/');
    expect(text).not.toContain('http://127.0.0.1:4747/preview/');
  });

  it('falls back to the relative preview path without a base url', () => {
    const text = compileInstructions({ compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` });
    expect(text).toContain(`/preview/${ID}/`);
  });

  it('says there is no previous compile, or gives the reuse hint with its paths', () => {
    expect(compileText()).toMatch(/no previous successful compile/i);
    const text = compileText({ previous: PREV });
    expect(text).toContain(PREV);
    expect(text).toContain(compilePaths(PREV).input);
    expect(text).toContain(`${compilePaths(PREV).app}/src/nodes`);
    expect(text).toMatch(/reuse|copy/i);
  });

  it('a pre-seeded app (seededFrom): update it in place — keep, rewrite, delete stale, refresh the template only on a version change', () => {
    const text = compileText({ previous: PREV, seededFrom: PREV });
    expect(text).toMatch(/pre-seeded/);
    expect(text).toContain(`copied the app of compile ${PREV} into ${compilePaths(ID).app}/`);
    expect(text).toContain(`${compilePaths(PREV).input}/ against ${compilePaths(ID).input}/`);
    expect(text).toMatch(/KEEP the modules of unchanged nodes where they are/);
    expect(text).toMatch(/delete the modules and wiring files of nodes and graphs that no longer exist/);
    expect(text).toContain('VG_RUNTIME_VERSION');
    expect(text).toContain(`Write ${compilePaths(ID).plan} fresh`);
    expect(text).toMatch(/Do not copy the template over it/);
    expect(text).toMatch(/6\. Update the Vite app/);
    expect(text).not.toMatch(/6\. Generate the Vite app/);
    // not seeded (no app to copy, or the copy failed): the template is copied as before
    const unseeded = compileText({ previous: PREV });
    expect(unseeded).not.toMatch(/pre-seeded/);
    expect(unseeded).toMatch(/6\. Generate the Vite app in .* from process\/templates\/vite-app/);
    expect(unseeded).toContain(`${compilePaths(PREV).app}/src/nodes`);
  });

  it('lists validator problems (errors first) or says there are none', () => {
    expect(compileText()).toMatch(/no problems/i);
    const text = compileText({ diagnostics: [diag(1, 'warning'), diag(2, 'error', { graph: 'main', node: 'osc1' })] });
    const errorAt = text.indexOf('problem 2');
    const warnAt = text.indexOf('problem 1');
    expect(errorAt).toBeGreaterThan(-1);
    expect(warnAt).toBeGreaterThan(errorAt);
    expect(text).toMatch(/1 error/);
    expect(text).toMatch(/1 warning/);
  });

  it('caps the problem list at 30 lines and says how many more there are', () => {
    const diagnostics = Array.from({ length: 45 }, (_, i) => diag(i));
    const text = compileText({ diagnostics });
    expect(text).toContain('problem 29');
    expect(text).not.toContain('problem 30\n');
    expect(text).not.toMatch(/problem 44\b/);
    expect(text).toContain('…and 15 more');
    // the full list is the snapshot's: in the event itself — `validate` would check the files on disk instead
    expect(text).toContain('"diagnostics" field');
    expect(text).not.toContain(`${CLIENT} validate --graph`);
  });
});

describe('compile instructions: attachments (M3, spec §12)', () => {
  const withAttachments = (attachments: { reference: number; embed: number }) =>
    compileInstructions({ compileId: ID, graph: 'main', paths: compilePaths(ID), diagnostics: [], previewUrl: `/preview/${ID}/` }, { url: 'http://127.0.0.1:4747/', attachments });

  it('says nothing about attachments when the snapshot has none', () => {
    expect(compileText()).not.toMatch(/attachment/i);
    expect(withAttachments({ reference: 0, embed: 0 })).not.toMatch(/attachment/i);
  });

  it('references: where they are, open every image / sketch, never ship them', () => {
    const text = withAttachments({ reference: 2, embed: 0 });
    expect(text).toContain('2 reference attachments');
    expect(text).toContain(`${compilePaths(ID).input}/assets/`);
    expect(text).toMatch(/open every reference image/i);
    expect(text).toMatch(/never copy.*reference/i);
    expect(text).not.toContain('ctx.attachment');
  });

  it('embeds: copied to app/public/assets/<nodeId>/<file name>, read with ctx.attachment(name)', () => {
    const text = withAttachments({ reference: 0, embed: 1 });
    expect(text).toContain('1 embedded attachment');
    expect(text).toContain(`${compilePaths(ID).app}/public/assets/<nodeId>/<file name>`);
    expect(text).toContain("ctx.attachment('<name>')");
    expect(text).toContain('process/compile.md');
  });

  it('both kinds', () => {
    const text = withAttachments({ reference: 1, embed: 3 });
    expect(text).toContain('1 reference attachment and 3 embedded attachments');
  });
});

describe('formatDiagnostic', () => {
  it('shows severity, code, location and message', () => {
    const line = formatDiagnostic(diag(1, 'error', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0, name: 'frequency' }, file: 'graphs/main.yml', line: 12 }));
    expect(line).toContain('error');
    expect(line).toContain('code-1');
    expect(line).toContain('main');
    expect(line).toContain('osc1');
    expect(line).toContain('frequency');
    expect(line).toContain('graphs/main.yml:12');
    expect(line).toContain('problem 1');
    expect(line).not.toContain('\n');
  });

  it('flattens multi-line messages and handles node types / unnamed ports', () => {
    const line = formatDiagnostic(diag(2, 'warning', { message: 'a\nb', nodeType: 'audio/dac', port: { side: 'output', index: 3 } }));
    expect(line).not.toContain('\n');
    expect(line).toContain('audio/dac');
    expect(line).toContain('#3');
  });

  it('formatDiagnosticList respects a custom maximum', () => {
    const lines = formatDiagnosticList([diag(1), diag(2), diag(3)], 2);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('…and 1 more');
    expect(formatDiagnosticList([], 5)).toEqual([]);
  });
});

describe('message instructions', () => {
  it('quotes the text and names reply / edit / wait commands', () => {
    const text = messageInstructions({ text: 'make it pink ✨' });
    expect(text).toContain('make it pink ✨');
    expect(text).toContain(`${CLIENT} notify`);
    expect(text).toContain(`${CLIENT} dialog`);
    expect(text).toContain(`${CLIENT} ask`);
    expect(text).toContain(`${CLIENT} validate`);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toMatch(/status agent/);
  });

  it('names the context graph, nodes and node type with their files', () => {
    const text = messageInstructions(
      { text: 'x', context: { graph: 'synth/voice', nodes: ['osc1', 'env'], nodeType: 'audio/dac' } },
      { files: { graph: 'graphs/synth/voice.yaml', nodeType: 'nodes/audio/dac.yaml' } },
    );
    expect(text).toContain('synth/voice');
    expect(text).toContain('graphs/synth/voice.yaml');
    expect(text).toContain('osc1, env');
    expect(text).toContain('nodes/audio/dac.yaml');
  });
});

describe('other event instructions', () => {
  it('answer: names the dialog, the chosen action and the text', () => {
    const text = answerInstructions({ dialogId: 'd-1', title: 'Pick a colour', action: 'Blue', text: 'navy please' });
    expect(text).toContain('Pick a colour');
    expect(text).toContain('Blue');
    expect(text).toContain('navy please');
    expect(text).toContain('d-1');
    expect(text).toContain(`${CLIENT} wait`);
  });

  it('cancel: stop, do not call compile done, then wait', () => {
    const text = cancelInstructions(ID);
    expect(text).toContain(ID);
    expect(text).toMatch(/do not call .*compile done/i);
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain('--state idle');
  });

  it('timeout: call wait again immediately', () => {
    expect(timeoutInstructions()).toContain(`${CLIENT} wait`);
    expect(timeoutInstructions()).toMatch(/again/);
  });

  it('shutdown: stop the loop and tell the user how to restart', () => {
    const text = shutdownInstructions({ root: '/home/artist/my synth' });
    expect(text).toMatch(/stop/i);
    expect(text).toMatch(/do not call .*wait/i);
    expect(text).toContain("vibegraph '/home/artist/my synth'");
    expect(shutdownInstructions()).toContain('vibegraph');
  });
});

describe('hello instructions', () => {
  const project: ProjectInfo = {
    root: '/home/artist/synth',
    vg: { vibegraph: '0.1.0', name: 'space-synth', description: 'A synth', main: 'main' },
    version: '0.1.0',
    url: 'http://127.0.0.1:4747/',
    previewBaseUrl: 'http://127.0.0.1:4747/preview/',
    socket: null,
    pid: 1,
  };

  it('explains the loop with concrete commands', () => {
    const text = helloInstructions({ project, pendingEvents: 0 });
    expect(text).toContain('space-synth');
    expect(text).toContain('AGENTS.md');
    expect(text).toContain(`${CLIENT} wait`);
    expect(text).toContain(`${CLIENT} status agent`);
    expect(text).toMatch(/no events/i);
  });

  it('mentions pending events and open dialogs', () => {
    const text = helloInstructions({ project, pendingEvents: 3, openDialogs: 2 });
    expect(text).toContain('3 events');
    expect(text).toContain('2 open dialogs');
    expect(helloInstructions({ project, pendingEvents: 1, openDialogs: 1 })).toContain('1 event ');
  });
});
