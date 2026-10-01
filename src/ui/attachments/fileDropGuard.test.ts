import { resetUiForTests, useUi } from '../state/ui';
import { DROP_HINT, claimFileDrop, installFileDropGuard } from './fileDropGuard';

/** jsdom has no DragEvent / DataTransfer: a cancelable MouseEvent carrying a fake dataTransfer. */
function drag(type: 'dragover' | 'dragenter' | 'drop', target: EventTarget, types: string[], files = types.includes('Files') ? 1 : 0) {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true });
  const dataTransfer = { types, files: { length: files }, dropEffect: 'none' as string };
  Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(ev);
  return { ev, dataTransfer };
}

const toasts = () => useUi.getState().toasts;
let off: () => void;
let host: HTMLDivElement;

beforeEach(() => {
  resetUiForTests();
  host = document.createElement('div');
  host.innerHTML = `
    <div id="explorer">Explorer <span id="row">main</span></div>
    <input id="text" type="text" />
    <textarea id="area"></textarea>
    <div id="editable" contenteditable="true"></div>
    <input id="picker" type="file" />
    <div role="dialog" id="dialog"><div id="in-dialog">pad margin</div></div>
    <div id="target">a drop target</div>
    <div id="dock"><span id="in-dock">Problems</span></div>
    <div class="cm-editor"><div class="cm-content" id="cm" contenteditable="true">code</div><div class="cm-gutters" id="gutter">1</div></div>`;
  document.body.appendChild(host);
  // a drop target that takes files (the canvas / Inspector / sketch stage do this in React)
  const take = (e: Event) => e.preventDefault();
  host.querySelector('#target')!.addEventListener('dragover', take);
  host.querySelector('#target')!.addEventListener('drop', (e) => {
    e.preventDefault();
    claimFileDrop(e);
  });
  // dockview cancels drags over its panels for its own overlays, without taking the files
  host.querySelector('#dock')!.addEventListener('dragover', take);
  host.querySelector('#dock')!.addEventListener('drop', take);
  off = installFileDropGuard(window);
});
afterEach(() => {
  off();
  host.remove();
});

describe('installFileDropGuard (a file dropped outside every drop target never leaves the app)', () => {
  it('a file dragged over / dropped on a non-target is cancelled (the browser does not open it), with a gentle hint', () => {
    const row = host.querySelector('#row')!;
    expect(drag('dragenter', row, ['Files']).ev.defaultPrevented).toBe(true);
    expect(drag('dragover', row, ['Files']).ev.defaultPrevented).toBe(true);
    const { ev } = drag('drop', row, ['Files']);
    expect(ev.defaultPrevented).toBe(true);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ level: 'info', message: DROP_HINT });
    expect(DROP_HINT).toBe('Drop files on a node or on the canvas');
  });

  it('drops on the page body itself are guarded too', () => {
    expect(drag('drop', document.body, ['Files']).ev.defaultPrevented).toBe(true);
    expect(toasts()).toHaveLength(1);
  });

  it('never interferes with a drop target that handled the drag (no second preventDefault, no hint)', () => {
    const target = host.querySelector('#target')!;
    const over = drag('dragover', target, ['Files']);
    expect(over.dataTransfer.dropEffect).toBe('none'); // untouched
    drag('drop', target, ['Files']);
    expect(toasts()).toHaveLength(0);
  });

  it('a panel that cancels the drag without taking the files (dockview) still gets the hint', () => {
    const { ev } = drag('drop', host.querySelector('#in-dock')!, ['Files']);
    expect(ev.defaultPrevented).toBe(true);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].message).toBe(DROP_HINT);
  });

  it('no hint over a code editor (CodeMirror takes dropped files itself)', () => {
    drag('drop', host.querySelector('#gutter')!, ['Files']);
    expect(toasts()).toHaveLength(0);
  });

  it('ignores drags without files: text, node types, graphs, dockview tabs', () => {
    for (const types of [['text/plain'], ['application/x-halugraph-node-type'], ['application/x-halugraph-graph'], ['text/uri-list', 'text/html'], []]) {
      expect(drag('dragover', host.querySelector('#row')!, types).ev.defaultPrevented, types.join()).toBe(false);
      expect(drag('drop', host.querySelector('#row')!, types).ev.defaultPrevented, types.join()).toBe(false);
    }
    expect(toasts()).toHaveLength(0);
  });

  it('text drops into fields keep the browser default (an in-page image drag carries text too)', () => {
    for (const id of ['#text', '#area', '#editable']) {
      const el = host.querySelector(id)!;
      expect(drag('dragover', el, ['text/uri-list', 'text/html', 'Files']).ev.defaultPrevented, id).toBe(false);
      expect(drag('drop', el, ['text/uri-list', 'text/html', 'Files']).ev.defaultPrevented, id).toBe(false);
    }
    expect(toasts()).toHaveLength(0);
  });

  it('a plain OS file dropped on a text field is still guarded (Chromium would open the file)', () => {
    expect(drag('drop', host.querySelector('#text')!, ['Files']).ev.defaultPrevented).toBe(true);
  });

  it('a native file input keeps its own drop behaviour', () => {
    const picker = host.querySelector('#picker')!;
    expect(drag('dragover', picker, ['Files']).ev.defaultPrevented).toBe(false);
    expect(drag('drop', picker, ['Files']).ev.defaultPrevented).toBe(false);
  });

  it('inside a dialog (the sketch pad margin) the drop is cancelled without the canvas hint', () => {
    expect(drag('drop', host.querySelector('#in-dialog')!, ['Files']).ev.defaultPrevented).toBe(true);
    expect(toasts()).toHaveLength(0);
  });

  it('uninstalling removes the listeners', () => {
    off();
    expect(drag('drop', host.querySelector('#row')!, ['Files']).ev.defaultPrevented).toBe(false);
    off = () => {};
  });
});
