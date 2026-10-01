/**
 * Ports editor for one side (inputs or outputs) of a node: rename inline (unnamed allowed), describe
 * (a live field per port — one typing burst is one undo step), add (like the canvas `+`: a free `in1` /
 * `out1` … name), remove (asks first when the port is wired), move up / down, and the port's wires as
 * chips — click a chip to reveal the peer node, × to disconnect that wire (or drop a dangling link).
 * Ports the node type declares and custom ports (spec §7.3) are listed in separate groups when a node
 * has both; moves stay within a group. Keyboard focus follows a moved port and stays in the list after
 * a removal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Chip, IconButton, TextField, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import CloseIcon from '@mui/icons-material/Close';
import LinkOffIcon from '@mui/icons-material/LinkOff';
import { disconnect, movePort, removePort, renamePort, setPortDescription, type GraphDoc, type GraphNode, type PortSpec, type Side } from '../../../shared';
import { addCustomPort, customFlagsKey } from '../../state/customPorts';
import { useStore } from '../../state/store';
import { showDialog } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { CommitField } from './fields';
import { focusInput } from './focus';
import { portDisplayName, portWires, removeDanglingLink, type WireInfo } from './model';
import { Section } from './Section';

export interface PortsEditorProps {
  graph: string;
  doc: GraphDoc;
  node: GraphNode;
  side: Side;
  /** The node type's declared ports (descriptions shown under matching names). */
  specs?: PortSpec[];
  /** false → names and structure are read-only (subgraph ports mirror the target's interface). */
  editable?: boolean;
  /** Color of the connection dots. */
  color: string;
  /** Note under the title (e.g. why the list is read-only). */
  note?: string;
}

const SIDE_TITLE: Record<Side, string> = { input: 'Inputs', output: 'Outputs' };

/** Apply one pure edit to the graph (one undo step). */
function edit(graph: string, fn: (g: GraphDoc) => GraphDoc) {
  useStore.getState().updateGraph(graph, fn);
}

export interface WireChipsProps {
  graph: string;
  nodeId: string;
  side: Side;
  /** Index of the port the wires belong to. */
  portIndex: number;
  wires: WireInfo[];
}

/** Wires of one port as chips: click → reveal the peer node, × / Delete → disconnect (dangling: remove the link). */
export function WireChips({ graph, nodeId, side, portIndex, wires }: WireChipsProps) {
  if (wires.length === 0) return null;
  const arrow = side === 'output' ? '→' : '←';
  const unwire = (w: WireInfo) => {
    if (!w.peer) {
      edit(graph, (g) => removeDanglingLink(g, nodeId, side, portIndex, w.link));
      return;
    }
    const self = { node: nodeId, index: portIndex };
    const [from, to] = side === 'output' ? [self, w.peer] : [w.peer, self];
    edit(graph, (g) => disconnect(g, from, to));
  };
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.5, pl: '4px' }} data-testid="wires">
      {wires.map((w, i) =>
        w.peer ? (
          <Chip
            key={`${i}:${w.link}`}
            size="small"
            variant="outlined"
            label={`${arrow} ${w.label}`}
            onClick={() => workbench.revealNode(graph, w.peer!.node)}
            onDelete={() => unwire(w)}
            deleteIcon={<CloseIcon aria-label={`Disconnect ${w.label}`} />}
            aria-label={`${side === 'output' ? 'Wired to' : 'Wired from'} ${w.label} — show in graph`}
            aria-keyshortcuts="Delete Backspace"
            title={`Show ${w.peer.node} in the graph · × disconnects`}
            sx={{ fontFamily: monoFont, fontSize: 11, height: 20, maxWidth: '100%', '& .MuiChip-deleteIcon': { fontSize: 14 } }}
          />
        ) : (
          <Tooltip key={`${i}:${w.link}`} title="Dangling link: no node or port with this name exists — × removes it">
            <Chip
              size="small"
              variant="outlined"
              color="warning"
              icon={<LinkOffIcon />}
              label={w.label}
              onDelete={() => unwire(w)}
              deleteIcon={<CloseIcon aria-label={`Remove dangling link ${w.label}`} />}
              aria-label={`Dangling link ${w.label}`}
              aria-keyshortcuts="Delete Backspace"
              sx={{ fontFamily: monoFont, fontSize: 11, height: 20, maxWidth: '100%', '& .MuiChip-deleteIcon': { fontSize: 14 } }}
            />
          </Tooltip>
        ),
      )}
    </Box>
  );
}

/**
 * A port's description (what the agent reads to implement it), bound to the store: every keystroke is an
 * edit, one typing burst is one undo step. A defined port shows its node type's description as the
 * placeholder (the instance text overrides it).
 */
function PortDescriptionField({ graph, nodeId, side, index, value, typeDescription, custom, display }: { graph: string; nodeId: string; side: Side; index: number; value: string; typeDescription: string; custom: boolean; display: string }) {
  const coalesce = `portdesc:${nodeId}:${side}:${index}`;
  const set = (text: string) => useStore.getState().updateGraph(graph, (g) => setPortDescription(g, nodeId, side, index, text), { coalesce });
  return (
    <TextField
      value={value}
      onChange={(e) => set(e.target.value)}
      onBlur={() => {
        if (value !== value.trim()) set(value.trim());
      }}
      placeholder={typeDescription || (custom ? `What is ${display} for? The agent reads this.` : 'Add a note for the agent…')}
      multiline
      minRows={1}
      maxRows={6}
      fullWidth
      slotProps={{ htmlInput: { 'aria-label': `${side === 'input' ? 'Input' : 'Output'} ${index} description`, spellCheck: true } }}
      sx={{
        mt: 0.125,
        // the port's own text reads as content; the type's description (placeholder) as a hint
        '& .MuiInputBase-root': { py: '2px', px: '6px', fontSize: 12, lineHeight: 1.4, color: 'text.primary', bgcolor: 'transparent' },
        '& .MuiInputBase-input::placeholder': { color: 'text.secondary', opacity: 1, fontStyle: 'italic' },
        '& .MuiOutlinedInput-root:not(:hover):not(.Mui-focused) .MuiOutlinedInput-notchedOutline': { borderColor: 'transparent' },
      }}
    />
  );
}

/** A caption between the defined and the custom ports of a side. */
function GroupLabel({ children }: { children: string }) {
  return (
    <Typography variant="caption" component="div" sx={{ color: 'text.secondary', fontWeight: 600, letterSpacing: '.04em', textTransform: 'uppercase', fontSize: 10.5, mt: 0.75, mb: 0.25 }}>
      {children}
    </Typography>
  );
}

/** Which control of a port row should take the keyboard focus after an edit. */
type FocusTarget = 'name' | 'up' | 'down' | 'remove';

interface PortRowProps {
  graph: string;
  node: GraphNode;
  side: Side;
  index: number;
  /** Index of the previous / next port of the same group (null at the group's ends). */
  prev: number | null;
  next: number | null;
  /** Not declared by the node type (spec §7.3): dashed dot, a "custom" note. */
  custom: boolean;
  wires: WireInfo[];
  spec?: PortSpec;
  editable: boolean;
  color: string;
  /** Focus this control of the row (then call onFocused). */
  focusTarget: FocusTarget | null;
  onFocused(): void;
  onMove(index: number, to: number, dir: 'up' | 'down'): void;
  onRemoved(index: number): void;
  siblingNames: string[];
}

function PortRow(props: PortRowProps) {
  const { graph, node, side, index, prev, next, custom, wires, spec, editable, color, focusTarget, onFocused, onMove, onRemoved, siblingNames } = props;
  const port = (side === 'input' ? node.inputs : node.outputs)[index];
  const inputRef = useRef<HTMLInputElement | null>(null);
  const upRef = useRef<HTMLButtonElement | null>(null);
  const downRef = useRef<HTMLButtonElement | null>(null);
  const removeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget === 'name') focusInput(inputRef.current, 'select');
    else {
      const [first, second] = focusTarget === 'up' ? [upRef, downRef] : focusTarget === 'down' ? [downRef, upRef] : [removeRef, removeRef];
      const el = first.current && !first.current.disabled ? first.current : second.current && !second.current.disabled ? second.current : removeRef.current;
      el?.focus();
    }
    onFocused();
  }, [focusTarget, onFocused]);

  const display = portDisplayName(port, index);
  const wired = wires.some((w) => w.peer !== null);
  // The instance's own port note wins over the node type's description of that port.
  const description = port.description?.trim() || spec?.description?.trim() || '';
  const sideWord = side === 'input' ? 'input' : 'output';
  const remove = async () => {
    if (wires.length > 0) {
      const res = await showDialog({
        title: `Remove ${sideWord} “${display}”?`,
        markdown: `It is wired to:\n\n${wires.map((w) => `- \`${w.label}\``).join('\n')}\n\nRemoving the port disconnects ${wires.length === 1 ? 'this wire' : `these ${wires.length} wires`}.`,
        actions: ['Cancel', 'Remove'],
      });
      if (res.action !== 'Remove') return;
    }
    // The graph may have changed while the dialog was open: remove the port we asked about — at its
    // index when it is still there, else the one port with its name — never a different one.
    let removedAt = -1;
    edit(graph, (g) => {
      const now = g.nodes.find((n) => n.id === node.id);
      const ports = now ? (side === 'input' ? now.inputs : now.outputs) : [];
      const named = port.name.trim() !== '' ? ports.flatMap((p, i) => (p.name === port.name ? [i] : [])) : [];
      removedAt = ports[index]?.name === port.name ? index : named.length === 1 ? named[0] : -1;
      return removedAt < 0 ? g : removePort(g, node.id, side, removedAt);
    });
    if (removedAt >= 0) onRemoved(removedAt);
  };
  const validate = (text: string) => {
    const name = text.trim();
    if (name === '') return null;
    return siblingNames.some((n, i) => i !== index && n === name) ? `Another ${sideWord} is already called “${name}”.` : null;
  };

  return (
    <Box
      data-testid={`port-${side}-${index}`}
      sx={{
        position: 'relative',
        display: 'grid',
        gridTemplateColumns: '14px minmax(0, 1fr) auto',
        columnGap: 0.5,
        alignItems: 'start',
        py: 0.5,
        px: 0.5,
        mx: -0.5,
        borderRadius: 1,
        '&:hover, &:focus-within': { bgcolor: 'action.hover' },
        '&:hover .hlg-port-actions, &:focus-within .hlg-port-actions': { opacity: 1 },
      }}
    >
      <Box
        aria-hidden
        data-testid="port-dot"
        data-wired={wired ? 'true' : 'false'}
        data-custom={custom ? 'true' : undefined}
        sx={{
          mt: '9px',
          width: 9,
          height: 9,
          borderRadius: '50%',
          border: `2px solid ${color}`,
          bgcolor: wired ? color : 'transparent',
          // custom ports: a dashed ring around the dot, as on the canvas
          ...(custom ? { outline: `1px dashed ${color}`, outlineOffset: '2px' } : {}),
        }}
      />
      <Box sx={{ minWidth: 0 }}>
        {editable ? (
          <CommitField
            bare
            label={`${sideWord === 'input' ? 'Input' : 'Output'} ${index} name`}
            value={port.name}
            placeholder={`(unnamed #${index})`}
            validate={validate}
            onCommit={(text) => edit(graph, (g) => renamePort(g, node.id, side, index, text))}
            inputRef={inputRef}
          />
        ) : (
          <Typography sx={{ fontSize: 13, py: '5px', px: '6px', fontStyle: port.name.trim() ? 'normal' : 'italic', color: port.name.trim() ? 'text.primary' : 'text.secondary', overflowWrap: 'anywhere' }}>
            {display}
          </Typography>
        )}
      </Box>
      {editable && (
        <Box className="hlg-port-actions" sx={{ display: 'flex', opacity: 0, transition: 'opacity 100ms', mt: '1px' }}>
          <Tooltip title="Move up">
            <span>
              <IconButton ref={upRef} aria-label={`Move ${display} up`} disabled={prev === null} onClick={() => prev !== null && onMove(index, prev, 'up')}>
                <ArrowUpwardIcon sx={{ fontSize: 15 }} />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title="Move down">
            <span>
              <IconButton ref={downRef} aria-label={`Move ${display} down`} disabled={next === null} onClick={() => next !== null && onMove(index, next, 'down')}>
                <ArrowDownwardIcon sx={{ fontSize: 15 }} />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title={wires.length ? 'Remove (disconnects its wires)' : 'Remove'}>
            <IconButton ref={removeRef} aria-label={`Remove ${display}`} onClick={() => void remove()} sx={{ '&:hover': { color: 'error.main' } }}>
              <CloseIcon sx={{ fontSize: 15 }} />
            </IconButton>
          </Tooltip>
        </Box>
      )}
      {(editable || description || wires.length > 0) && (
        <Box sx={{ gridColumn: '2 / 4', minWidth: 0 }}>
          {editable ? (
            <PortDescriptionField graph={graph} nodeId={node.id} side={side} index={index} value={port.description ?? ''} typeDescription={spec?.description?.trim() ?? ''} custom={custom} display={display} />
          ) : (
            description && (
              <Typography variant="caption" component="div" sx={{ color: 'text.secondary', px: '6px', lineHeight: 1.35, mt: 0.125 }}>
                {description}
              </Typography>
            )
          )}
          <WireChips graph={graph} nodeId={node.id} side={side} portIndex={index} wires={wires} />
        </Box>
      )}
    </Box>
  );
}

/** Inputs or outputs of a node, as a collapsible section. */
export function PortsEditor({ graph, doc, node, side, specs, editable = true, color, note }: PortsEditorProps) {
  const ports = side === 'input' ? node.inputs : node.outputs;
  const [focusReq, setFocusReq] = useState<{ index: number; target: FocusTarget } | 'add' | null>(null);
  const clearFocus = useCallback(() => setFocusReq(null), []);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const names = ports.map((p) => p.name);
  const title = SIDE_TITLE[side];
  const flagsKey = useStore((s) => customFlagsKey(s, graph, node.id));
  const custom = useMemo(() => {
    const bits = flagsKey.split('|')[side === 'input' ? 0 : 1] ?? '';
    return ports.map((_, i) => bits[i] === '1');
  }, [flagsKey, side, ports]);
  const groups = useMemo(() => {
    const defined = ports.flatMap((_, i) => (custom[i] ? [] : [i]));
    const own = ports.flatMap((_, i) => (custom[i] ? [i] : []));
    return { defined, custom: own };
  }, [ports, custom]);
  // like the canvas `+`: a free in1 / out1 … name, one undo step
  const add = () => {
    const ref = addCustomPort(graph, node.id, side);
    if (ref) setFocusReq({ index: ref.index, target: 'name' });
  };
  const move = useCallback(
    (index: number, to: number, dir: 'up' | 'down') => {
      edit(graph, (g) => movePort(g, node.id, side, index, to));
      setFocusReq({ index: to, target: dir });
    },
    [graph, node.id, side],
  );
  // Keep the keyboard in the list: the next port's ×, else the previous one's, else "+".
  const removed = useCallback(
    (index: number) => {
      const graphs = useStore.getState().graphs;
      const now = Object.hasOwn(graphs, graph) ? graphs[graph].doc.nodes.find((n) => n.id === node.id) : undefined;
      const left = now ? (side === 'input' ? now.inputs : now.outputs).length : 0;
      setFocusReq(left === 0 ? 'add' : { index: Math.min(index, left - 1), target: 'remove' });
    },
    [graph, node.id, side],
  );
  useEffect(() => {
    if (focusReq !== 'add') return;
    addRef.current?.focus();
    setFocusReq(null);
  }, [focusReq]);
  const specFor = (name: string) => (name.trim() ? specs?.find((s) => s.name === name) : undefined);
  return (
    <Section
      id={`ports-${side}`}
      title={title}
      count={ports.length}
      actions={
        editable ? (
          <Tooltip title={`Add ${side}`}>
            <IconButton ref={addRef} aria-label={`Add ${side}`} onClick={add}>
              <AddIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
        ) : undefined
      }
    >
      {note && (
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mb: 0.5, lineHeight: 1.35 }}>
          {note}
        </Typography>
      )}
      {ports.length === 0 ? (
        <Box
          sx={{
            fontSize: 12,
            color: 'text.secondary',
            py: 0.75,
            px: 1,
            borderRadius: 1,
            border: '1px dashed',
            borderColor: (t) => alpha(t.palette.text.secondary, 0.3),
          }}
        >
          No {side}s{editable ? ` — add one with +` : ''}.
        </Box>
      ) : (
        (['defined', 'custom'] as const).map((group) => {
          const list = groups[group];
          if (list.length === 0) return null;
          const both = groups.defined.length > 0 && groups.custom.length > 0;
          return (
            <Box key={group} role="group" aria-label={group === 'defined' ? `${title} from ${node.type}` : `Custom ${side}s`} data-testid={`ports-${side}-${group}`}>
              {both && <GroupLabel>{group === 'defined' ? `From ${node.type}` : 'Custom · only this node'}</GroupLabel>}
              {list.map((index, k) => (
                <PortRow
                  key={index}
                  graph={graph}
                  node={node}
                  side={side}
                  index={index}
                  prev={k > 0 ? list[k - 1] : null}
                  next={k < list.length - 1 ? list[k + 1] : null}
                  custom={custom[index] ?? false}
                  wires={portWires(doc, node.id, side, index)}
                  spec={specFor(ports[index].name)}
                  editable={editable}
                  color={color}
                  focusTarget={focusReq !== null && focusReq !== 'add' && focusReq.index === index ? focusReq.target : null}
                  onFocused={clearFocus}
                  onMove={move}
                  onRemoved={removed}
                  siblingNames={names}
                />
              ))}
            </Box>
          );
        })
      )}
    </Section>
  );
}
