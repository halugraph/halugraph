/**
 * Inline name + description editor of one port (spec §7.3 custom ports), shown as a small card under
 * the port's row. Opened by a click on `+` (a fresh port), the port menu's "Edit name & description…",
 * F2 on a port that was just created, or a double-click on a custom port's label.
 *
 * Enter (in either field; Shift+Enter is a new line in the description) or moving the focus out of the
 * card confirms (except the second press of a double-click on `+`); Esc cancels — and removes a port that
 * was just added by `+`. Confirming a fresh port
 * folds the edit into the step that added it, so the whole `+` gesture is ONE undo step.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import type { Port } from '../../../../shared';
import { cancelNewPort, editCustomPort, portNameProblem } from '../../../state/customPorts';
import { useBeforeSave } from '../../../state/useBeforeSave';
import { useGraphEditor, type PortEditorRequest } from '../editorContext';

export interface PortEditorProps {
  request: PortEditorRequest;
  port: Port;
}

/** The card; closes itself through the per-editor UI store. */
export function PortEditor({ request, port }: PortEditorProps) {
  const { graph, ui, focusCanvas } = useGraphEditor();
  const [name, setName] = useState(port.name);
  const [description, setDescription] = useState(port.description ?? '');
  const nameRef = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const id = useId();
  const problem = portNameProblem(graph, request, name);
  const side = request.side === 'input' ? 'input' : 'output';

  const cardRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    nameRef.current?.focus({ preventScroll: true });
    nameRef.current?.select();
  }, []);

  // Artists double-click `+`: the first click opened this card, the second press lands where `+` was —
  // on the new port. Keep the focus here (that press would blur and close the card) instead.
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (e.detail >= 2 && !(e.target instanceof Node && cardRef.current?.contains(e.target))) e.preventDefault();
    };
    window.addEventListener('mousedown', onMouseDown, true);
    return () => window.removeEventListener('mousedown', onMouseDown, true);
  }, []);

  const close = (refocus: boolean) => {
    done.current = true;
    ui.setState((s) => (s.portEditor === request ? { portEditor: null } : s));
    if (refocus) focusCanvas();
  };

  /** Apply what is typed (an invalid name is dropped, the description still counts). */
  const confirm = (refocus: boolean) => {
    if (done.current) return;
    const patch: { name?: string; description?: string } = {};
    if (name.trim() !== port.name && !portNameProblem(graph, request, name)) patch.name = name;
    if (description.trim() !== (port.description ?? '').trim()) patch.description = description;
    if (patch.name !== undefined || patch.description !== undefined) editCustomPort(graph, request, patch, { amend: request.fresh });
    close(refocus);
  };

  const cancel = () => {
    if (done.current) return;
    if (request.fresh) cancelNewPort(graph, request, request.addedDoc);
    close(true);
  };

  useBeforeSave(() => confirm(false)); // Save / Compile while typing: what is typed counts

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && !(e.shiftKey && e.currentTarget instanceof HTMLTextAreaElement)) {
      e.preventDefault();
      if (problem) nameRef.current?.focus();
      else confirm(true);
    }
  };

  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    confirm(false);
  };

  return (
    <div
      ref={cardRef}
      className={`hlg-port-editor hlg-port-editor--${side} nodrag nopan nowheel`}
      role="group"
      aria-label={`${side === 'input' ? 'Input' : 'Output'} port of ${request.node}`}
      onBlur={onBlur}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <label className="hlg-port-editor__label" htmlFor={`${id}-name`}>
        {request.fresh ? `New ${side}` : `${side === 'input' ? 'Input' : 'Output'} port`}
      </label>
      <input
        id={`${id}-name`}
        ref={nameRef}
        className={`hlg-port-editor__name${problem ? ' hlg-port-editor__name--error' : ''}`}
        value={name}
        placeholder="name"
        aria-label="Port name"
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {problem && (
        <div id={`${id}-problem`} className="hlg-port-editor__problem" role="alert">
          {problem}
        </div>
      )}
      <textarea
        className="hlg-port-editor__description"
        value={description}
        placeholder={side === 'input' ? 'What comes in? The agent reads this.' : 'What goes out? The agent reads this.'}
        aria-label="Port description"
        rows={2}
        onChange={(e) => setDescription(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="hlg-port-editor__hint" aria-hidden>
        Enter to confirm · Esc {request.fresh ? 'removes the port' : 'cancels'}
      </div>
    </div>
  );
}
