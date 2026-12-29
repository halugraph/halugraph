/**
 * Building blocks of the canvas nodes. Styling lives in one stylesheet on the canvas root
 * (graphStyles.ts, `.hlg-*` classes) so hundreds of nodes don't each generate emotion classes; the
 * per-node color travels as the CSS variable `--c` (and `--on-c` for text on it).
 */
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Box, Tooltip } from '@mui/material';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import { Handle, Position } from '@xyflow/react';
import type { Diagnostic, GraphNode, NodeTypeDef, Port } from '../../../../shared';
import { nodeTypeIcon } from '../../../components/NodeTypeIcon';
import { useStore } from '../../../state/store';
import { docOf, editPortInline, setNodeAction } from '../actions';
import { readableTextColor } from '../colors';
import { useEditorUi, useGraphEditor } from '../editorContext';
import { handleId, plusHandleId } from '../handles';
import { addPort } from '../touch';
import { sortProblems } from '../problems';
import { portDescription, type CustomPorts } from './hooks';
import { PortEditor } from './PortEditor';

/** Inline style carrying the node color. */
export function colorVars(color: string): CSSProperties {
  // CSS custom properties are valid inline styles but not part of React's CSSProperties type
  return { '--c': color, '--on-c': readableTextColor(color) } as CSSProperties;
}

/** Placeholder of an empty action. */
export const ACTION_PLACEHOLDER = 'Describe what this node should do…';

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

/** The type icon in the node header (the shared node type icon, as in the Library and the Inspector). */
export function NodeIcon({ type, def }: { type: string; def: NodeTypeDef | undefined }) {
  const Icon = nodeTypeIcon(type, def);
  return (
    <span className="hlg-node__icon" aria-hidden>
      <Icon />
    </span>
  );
}

/** Colored node header: icon, title, subtitle, extras and the problems badge. */
export function NodeHeader({ title, subtitle, type, def, problems, extra }: { title: string; subtitle: string; type: string; def: NodeTypeDef | undefined; problems: Diagnostic[]; extra?: ReactNode }) {
  return (
    <div className="hlg-node__header">
      <NodeIcon type={type} def={def} />
      <div className="hlg-node__titles">
        <div className="hlg-node__title">{title}</div>
        <div className="hlg-node__type">{subtitle}</div>
      </div>
      {extra}
      <ProblemsBadge problems={problems} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Diagnostics badge
// ---------------------------------------------------------------------------

const SEVERITY_ICON = { error: ErrorOutlined, warning: WarningAmberOutlined, info: InfoOutlined } as const;

/**
 * Error / warning count with a tooltip listing the messages (spec §7.3). Info notes (e.g. "no action
 * yet") are not badged — every fresh node has them — but are listed in the tooltip when a badge shows.
 */
export const ProblemsBadge = memo(function ProblemsBadge({ problems }: { problems: Diagnostic[] }) {
  const errors = problems.filter((p) => p.severity === 'error').length;
  const warnings = problems.filter((p) => p.severity === 'warning').length;
  if (errors + warnings === 0) return null;
  const severity = errors ? 'error' : 'warning';
  const count = errors || warnings;
  const Icon = SEVERITY_ICON[severity];
  const sorted = sortProblems(problems);
  const label = [errors && `${errors} error${errors === 1 ? '' : 's'}`, warnings && `${warnings} warning${warnings === 1 ? '' : 's'}`].filter(Boolean).join(', ');
  return (
    <Tooltip
      enterDelay={200}
      placement="top"
      title={
        <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none', maxWidth: 360 }}>
          {sorted.slice(0, 8).map((p) => {
            const I = SEVERITY_ICON[p.severity];
            return (
              <Box component="li" key={p.id} sx={{ display: 'flex', gap: 0.75, alignItems: 'flex-start', py: 0.25 }}>
                <I sx={{ fontSize: 14, mt: '2px', color: `${p.severity === 'info' ? 'info' : p.severity}.main` }} />
                <span>{p.message}</span>
              </Box>
            );
          })}
          {sorted.length > 8 && <li>… and {sorted.length - 8} more (see Problems)</li>}
        </Box>
      }
    >
      <span className={`hlg-badge hlg-badge--${severity}`} role="status" aria-label={label} data-testid="node-problems">
        <Icon />
        {count}
      </span>
    </Tooltip>
  );
});

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

function PortLabel({ port, side, def, custom, onEdit }: { port: Port; side: 'input' | 'output'; def: NodeTypeDef | undefined; custom: boolean; onEdit?: () => void }) {
  const name = port.name.trim() === '' ? '·' : port.name;
  const description = portDescription(def, side, port.name, port.description);
  const label = (
    <span
      className="hlg-port__name"
      onDoubleClick={
        onEdit
          ? (e) => {
              e.stopPropagation();
              onEdit();
            }
          : undefined
      }
    >
      {name}
    </span>
  );
  const title = custom ? (
    <>
      {description && <div>{description}</div>}
      <div style={{ opacity: 0.75, marginTop: description ? 2 : 0 }}>Custom {side} · double-click to {description ? 'edit' : 'describe it'}</div>
    </>
  ) : (
    description
  );
  if (!title) return label;
  return (
    <Tooltip title={title} placement={side === 'input' ? 'left' : 'right'} enterDelay={450}>
      {label}
    </Tooltip>
  );
}

/** A port handle (`in:<i>` left / `out:<i>` right), filled when wired; custom ports get a dashed ring. */
export function PortHandle({ side, index, connected, name, custom = false }: { side: 'input' | 'output'; index: number; connected: boolean; name: string; custom?: boolean }) {
  return (
    <Handle
      type={side === 'input' ? 'target' : 'source'}
      position={side === 'input' ? Position.Left : Position.Right}
      id={handleId(side, index)}
      className={`hlg-handle${connected ? ' hlg-handle--wired' : ''}${custom ? ' hlg-handle--custom' : ''}`}
      aria-label={`${side === 'input' ? 'Input' : 'Output'} ${name.trim() || `#${index}`}${custom ? ' (custom)' : ''}`}
    />
  );
}

/**
 * The `+` handle after the last port of a side (spec §7.3): a click adds a port and opens its editor;
 * a wire, a wire end or a bulk rewire dropped on it creates a wired port. It never starts a wire.
 */
export function PlusHandle({ side, nodeId }: { side: 'input' | 'output'; nodeId: string }) {
  const { graph, ui } = useGraphEditor();
  const word = side === 'input' ? 'input' : 'output';
  return (
    <Tooltip title={`Add ${word} — click, or drop a wire here`} placement={side === 'input' ? 'left' : 'right'} enterDelay={500} disableInteractive>
      <Handle
        type={side === 'input' ? 'target' : 'source'}
        position={side === 'input' ? Position.Left : Position.Right}
        id={plusHandleId(side)}
        isConnectableStart={false}
        className={`hlg-handle hlg-plus hlg-plus--${side === 'input' ? 'in' : 'out'}`}
        role="button"
        aria-label={`Add ${word} to ${nodeId}`}
        onClick={(e: MouseEvent) => {
          e.stopPropagation();
          addPort(graph, ui, nodeId, side);
        }}
      >
        <svg viewBox="0 0 10 10" aria-hidden focusable="false">
          <path d="M5 2.2v5.6M2.2 5h5.6" />
        </svg>
      </Handle>
    </Tooltip>
  );
}

export interface PortRowsProps {
  node: GraphNode;
  def: NodeTypeDef | undefined;
  connected: ReadonlySet<string>;
  /** Custom-port flags per side (spec §7.3); missing = defined. */
  custom?: CustomPorts;
  /** Show the `+` handles (every node except comment / graph-input / graph-output). */
  plus?: boolean;
}

/**
 * Input and output rows side by side (inputs left, outputs right). The `+` of a side sits in the row after
 * its last port, so it only adds a row when both sides are equally long. The inline port editor opens
 * under its port's row; a port just created by `+` pulses.
 */
export function PortRows({ node, def, connected, custom, plus = false }: PortRowsProps) {
  const { ui } = useGraphEditor();
  const editor = useEditorUi((s) => (s.portEditor && s.portEditor.node === node.id ? s.portEditor : null));
  const fresh = useEditorUi((s) => (s.freshPort && s.freshPort.node === node.id ? s.freshPort : null));
  const plusIn = plus ? 1 : 0;
  const rows = Math.max(node.inputs.length + plusIn, node.outputs.length + plusIn);
  if (rows === 0) return null;
  const out: ReactNode[] = [];
  const cell = (side: 'input' | 'output', i: number): ReactNode => {
    const ports = side === 'input' ? node.inputs : node.outputs;
    const port = ports[i];
    const cls = side === 'input' ? 'hlg-port--in' : 'hlg-port--out';
    if (!port) {
      if (plus && i === ports.length) {
        return (
          <div className={`hlg-port ${cls} hlg-port--plus`} key={side}>
            <PlusHandle side={side} nodeId={node.id} />
          </div>
        );
      }
      return side === 'input' ? <span key={side} /> : null;
    }
    const isCustom = (side === 'input' ? custom?.inputs : custom?.outputs)?.[i] ?? false;
    const wired = connected.has(handleId(side, i));
    const isFresh = fresh !== null && fresh.side === side && fresh.index === i;
    const classes = ['hlg-port', cls, wired ? 'hlg-port--wired' : '', port.name.trim() ? '' : 'hlg-port--unnamed', isCustom ? 'hlg-port--custom' : '', isFresh ? 'hlg-port--fresh' : ''].filter(Boolean).join(' ');
    // custom ports, and the port a drop on `+` just made (on a subgraph node it is defined: mirrored)
    const edit = isCustom || isFresh ? () => editPortInline(ui, { node: node.id, side, index: i }) : undefined;
    const handle = <PortHandle side={side} index={i} connected={wired} name={port.name} custom={isCustom} />;
    const label = <PortLabel port={port} side={side} def={def} custom={isCustom} onEdit={edit} />;
    return (
      <div className={classes} key={side}>
        {side === 'input' ? (
          <>
            {handle}
            {label}
          </>
        ) : (
          <>
            {label}
            {handle}
          </>
        )}
      </div>
    );
  };
  for (let i = 0; i < rows; i++) {
    const onlyPlus = i >= node.inputs.length && i >= node.outputs.length;
    const editing = editor && editor.index === i ? editor : null;
    const editPort = editing ? (editing.side === 'input' ? node.inputs : node.outputs)[i] : undefined;
    out.push(
      <div className={`hlg-port-row${onlyPlus ? ' hlg-port-row--plus' : ''}`} key={i}>
        {cell('input', i)}
        {cell('output', i)}
        {editing && editPort && <PortEditor key={`${editing.side}:${editing.index}`} request={editing} port={editPort} />}
      </div>,
    );
  }
  return <div className="hlg-node__ports">{out}</div>;
}

// ---------------------------------------------------------------------------
// Action: preview + inline editor
// ---------------------------------------------------------------------------

/** First lines of the action (or a placeholder); double-click edits. */
export function ActionPreview({ text, placeholder = ACTION_PLACEHOLDER, onEdit, className = 'hlg-node__action' }: { text: string; placeholder?: string; onEdit?: () => void; className?: string }) {
  const empty = text.trim() === '';
  return (
    <div
      className={`${className}${empty ? ` ${className}--empty` : ''}`}
      onDoubleClick={
        onEdit
          ? (e) => {
              e.stopPropagation();
              onEdit();
            }
          : undefined
      }
      title={onEdit ? 'Double-click to edit' : undefined}
    >
      <div className="hlg-clamp">{empty ? placeholder : text}</div>
    </div>
  );
}

/**
 * Inline editor for a node's action (or a comment's text). Every keystroke goes to the store so the
 * Inspector follows live, but the whole session is ONE undo step (first edit records it, later ones
 * don't). Ctrl/Cmd+Enter or blur commits; Esc restores the text from before the session.
 */
export function InlineActionEditor({ nodeId, initial, onDone, className = 'hlg-node__editor', placeholder = ACTION_PLACEHOLDER }: { nodeId: string; initial: string; onDone: () => void; className?: string; placeholder?: string }) {
  const { graph, focusCanvas } = useGraphEditor();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const session = useRef<{ original: string; wrote: boolean; lastDoc: unknown; done: boolean }>({ original: initial, wrote: false, lastDoc: null, done: false });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 260)}px`;
  }, [value]);

  const finish = (refocus: boolean) => {
    if (session.current.done) return;
    session.current.done = true;
    onDone();
    if (refocus) focusCanvas();
  };

  const change = (text: string) => {
    setValue(text);
    const s = session.current;
    setNodeAction(graph, nodeId, text, s.wrote ? { history: false } : {});
    s.wrote = true;
    s.lastDoc = docOf(graph) ?? null;
  };

  const cancel = () => {
    const s = session.current;
    if (s.wrote) {
      // Our session is still the latest edit: undo it cleanly (redo can bring it back).
      if (docOf(graph) === s.lastDoc) useStore.getState().undo(graph);
      else setNodeAction(graph, nodeId, s.original);
    }
    finish(true);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      finish(true);
    }
  };

  return (
    <textarea
      ref={ref}
      className={`${className} nodrag nopan nowheel`}
      value={value}
      placeholder={placeholder}
      aria-label={`Action of ${nodeId}`}
      spellCheck
      onChange={(e) => change(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={() => finish(false)}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      rows={3}
    />
  );
}
