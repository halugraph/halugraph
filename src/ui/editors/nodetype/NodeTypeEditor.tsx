/**
 * Node type editor (`node:<name>` tabs, spec §7.1/§3.3): a form for everything in nodes/<name>.yaml —
 * appearance (description, category, color, icon, with a live canvas preview), the four core fields
 * the AI compiler reads (markdown editors with preview), default ports, usages across graphs — and a
 * YAML tab for the raw file. Edits go through store.updateNodeType (via history.ts: coalesced typing,
 * editor-level undo/redo); saving is the global Save (Ctrl+S).
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  ButtonGroup,
  Chip,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import AddCircleOutlineOutlined from '@mui/icons-material/AddCircleOutlineOutlined';
import ArrowDropDownIcon from '@mui/icons-material/ArrowDropDown';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import DriveFileRenameOutlineOutlined from '@mui/icons-material/DriveFileRenameOutlineOutlined';
import ExtensionOutlined from '@mui/icons-material/ExtensionOutlined';
import FileCopyOutlined from '@mui/icons-material/FileCopyOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import RedoIcon from '@mui/icons-material/Redo';
import RestoreOutlined from '@mui/icons-material/RestoreOutlined';
import UndoIcon from '@mui/icons-material/Undo';
import { isValidEntityName, lastSegment, serializeNodeTypeYaml, validateNodeType } from '../../../shared';
import type { Diagnostic, NodeTypeDef, PortSpec, Side } from '../../../shared/types';
import { normalizeEntityInput } from '../../commands/builtin';
import { portableNameProblem } from '../../state/names';
import { isTextInputTarget } from '../../commands/keybindings';
import { IS_MAC, matchKeybinding, parseKeybinding } from '../../commands/registry';
import { LevelIcon } from '../../notifications/LevelIcon';
import { requestAddNode } from '../../state/events';
import { useStore, type DocState } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { workbench } from '../../state/workbench';
import { editorId } from '../../layout/panelIds';
import { checkName } from '../../panels/explorer/tree';
import { monoFont } from '../../theme';
import { CategoryField, ColorField, IconField } from './fields';
import {
  canRedoNodeType,
  canUndoNodeType,
  editNodeType,
  installNodeTypeHistorySync,
  redoNodeType,
  undoNodeType,
  useNodeTypeHistory,
} from './history';
import { MarkdownField } from './MarkdownField';
import {
  CORE_FIELDS,
  addPortSpec,
  effectiveCategory,
  isSpecialType,
  knownCategories,
  movePortSpec,
  readableTextOn,
  removePortSpec,
  setOptionalField,
  suggestPortName,
  tint,
  updatePortSpec,
  type OptionalField,
} from './model';
import { NodeIcon, typeColor } from './nodeIcons';
import { NodePreview } from './NodePreview';
import { PortsEditor } from './PortsEditor';
import { Usages, useUsageCount } from './Usages';
import { useFocusOnActivate } from './useFocusOnActivate';
import { YamlTab } from './YamlTab';
import { say } from '../../brand';

const NAME_HELP = 'Letters, digits, `_`, `-` and `.`; use `/` for folders (e.g. `effects/wobble`).';

/** What halugraph does specially with the six built-in types (spec §3.4). */
const SPECIAL_NOTES: Record<string, string> = {
  output: say('This is the app itself: everything wired into its `content` becomes the page. halugraph treats this type specially — keep its name `output`.'),
  freeform:
    'Freeform nodes carry their own function, approach, deliverables and preconditions on each instance (written in the Inspector). This file only describes the type in general.',
  'graph-input': say('Each graph-input node becomes an input port of its graph when the graph is used as a subgraph. halugraph handles its port specially.'),
  'graph-output': say('Each graph-output node becomes an output port of its graph when the graph is used as a subgraph. halugraph handles its port specially.'),
  subgraph: 'Subgraph nodes call another graph; their ports mirror that graph’s inputs and outputs, so default ports here are ignored.',
  comment: 'Comments are sticky notes on the canvas. The compiler reads them for intent but never builds them.',
};

const UNDO = parseKeybinding('Ctrl+Z')!;
const REDO = [parseKeybinding('Ctrl+Shift+Z')!, parseKeybinding('Ctrl+Y')!];

function hasOwn<T>(rec: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

/** Node type editor for `node:<name>` tabs. */
export function NodeTypeEditor({ name }: { name: string }) {
  const entry = useStore((s) => (hasOwn(s.nodeTypes, name) ? s.nodeTypes[name] : undefined));
  const ready = useStore((s) => s.ready);
  const pendingDelete = useStore((s) => s.pendingDeletes.nodes.includes(name));
  useEffect(() => installNodeTypeHistorySync(), []);

  return (
    <Box
      data-tour={`node:${name}`}
      sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: 'hlg.editor', color: 'text.primary', minHeight: 0 }}
    >
      {entry ? <Editor name={name} entry={entry} /> : <NotFound name={name} ready={ready} pendingDelete={pendingDelete} />}
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Not found / loading
// ---------------------------------------------------------------------------

function NotFound({ name, ready, pendingDelete }: { name: string; ready: boolean; pendingDelete: boolean }) {
  const valid = (() => {
    try {
      return isValidEntityName(name);
    } catch {
      return false;
    }
  })();
  // a graph may name a type Windows cannot store (a hand-edited file): say why instead of offering Create
  const unportable = valid ? portableNameProblem(name) : null;
  if (!ready) {
    return (
      <Box sx={{ p: 4, color: 'text.secondary' }} role="status">
        <Typography variant="body2">Loading node type {name}…</Typography>
      </Box>
    );
  }
  return (
    <Box sx={{ flex: 1, display: 'grid', placeItems: 'center', p: 4, overflow: 'auto' }}>
      <Box sx={{ maxWidth: 440, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5 }}>
        <ExtensionOutlined sx={{ fontSize: 44, color: 'text.disabled' }} />
        <Typography variant="h6" component="h1">
          {pendingDelete ? 'Node type deleted' : 'Node type not found'}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {pendingDelete ? (
            <>
              <Box component="code" sx={{ fontFamily: monoFont }}>{name}</Box> is deleted. The file is removed from <code>nodes/</code> with the next save.
            </>
          ) : (
            <>
              There is no <Box component="code" sx={{ fontFamily: monoFont }}>nodes/{name}.yaml</Box> in this project. It may have been renamed or deleted.
              {unportable && (
                <>
                  <br />
                  It can’t be created: {unportable}
                </>
              )}
            </>
          )}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, mt: 1 }}>
          {!pendingDelete && valid && !unportable && (
            <Button
              variant="contained"
              onClick={() => {
                if (!useStore.getState().createNodeType(name)) notify(`Could not create "${name}".`, 'error');
              }}
            >
              Create {name}
            </Button>
          )}
          <Button variant="outlined" onClick={() => workbench.closeEditor('node', name)}>
            Close
          </Button>
        </Box>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

type TabId = 'definition' | 'yaml';

function Editor({ name, entry }: { name: string; entry: DocState<NodeTypeDef> }) {
  const doc = entry.doc;
  const [tab, setTab] = useState<TabId>('definition');
  const rootRef = useRef<HTMLDivElement>(null);
  const usagesRef = useRef<HTMLDivElement>(null);
  const nodeTypes = useStore((s) => s.nodeTypes);
  const serverDiagnostics = useStore((s) => s.server?.diagnostics);
  const categories = useMemo(() => knownCategories(nodeTypes), [nodeTypes]);
  const category = effectiveCategory(name, doc);
  const fallbackColor = useMemo(() => typeColor(name, { ...doc, color: undefined }), [name, doc]);
  const color = typeColor(name, doc);
  const usageCount = useUsageCount(name);

  const problems = useMemo<Diagnostic[]>(() => {
    const seen = new Set<string>();
    const out: Diagnostic[] = [];
    const agent = (serverDiagnostics ?? []).filter((d) => d.nodeType === name);
    for (const d of [...entry.diagnostics, ...validateNodeType(doc, name), ...agent]) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      out.push(d);
    }
    return out;
  }, [entry.diagnostics, doc, name, serverDiagnostics]);

  // The file on disk is not valid YAML: the form shows only what could be read of it, and saving
  // would write just that. The YAML tab shows the file as it is so it can be fixed there.
  const fileBroken = entry.onDisk && !entry.dirty && entry.diagnostics.some((d) => d.source === 'yaml' && d.severity === 'error');

  // Take the keyboard focus when the tab opens or becomes active (quick open / explorer / clicking
  // the tab leave it to the editor), so Ctrl+Z works right away.
  useFocusOnActivate(editorId('node', name), rootRef);

  const setField = (key: OptionalField, value: string) => editNodeType(name, (d) => setOptionalField(d, key, value), { coalesce: key });
  const setCore = (key: (typeof CORE_FIELDS)[number]['key'], value: string) =>
    editNodeType(name, (d) => (d[key] === value ? d : { ...d, [key]: value }), { coalesce: key });

  const editPorts = (side: Side, fn: (list: PortSpec[]) => PortSpec[], coalesce?: string) =>
    editNodeType(
      name,
      (d) => {
        const key = side === 'input' ? 'inputs' : 'outputs';
        const cur = d[key];
        const next = fn(cur ?? []);
        if (next === (cur ?? [])) return d;
        // Removing the last port of a list that did not exist on disk restores "no list".
        if (next.length === 0 && entry.base[key] === undefined) {
          const { [key]: _gone, ...rest } = d;
          return rest;
        }
        return { ...d, [key]: next };
      },
      coalesce ? { coalesce } : {},
    );

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTextInputTarget(e.target)) return; // text fields and CodeMirror have their own undo
    if (matchKeybinding(UNDO, e, IS_MAC)) {
      e.preventDefault();
      undoNodeType(name);
    } else if (REDO.some((b) => matchKeybinding(b, e, IS_MAC))) {
      e.preventDefault();
      redoNodeType(name);
    }
  };

  const showUsages = () => {
    setTab('definition');
    setTimeout(() => usagesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };

  return (
    <Box
      ref={rootRef}
      tabIndex={-1}
      aria-label={`Node type ${name}`}
      onKeyDown={onKeyDown}
      sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, outline: 'none' }}
    >
      <Header
        name={name}
        entry={entry}
        color={color}
        category={category}
        usageCount={usageCount}
        onShowUsages={showUsages}
        tab={tab}
        onTab={setTab}
        problemCount={problems.filter((p) => p.severity !== 'info').length}
        problemLevel={worstSeverity(problems)}
      />
      <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }} data-testid="nodetype-scroll">
        <Box sx={{ maxWidth: 1000, mx: 'auto', px: { xs: 2, sm: 3 }, py: 2.5, display: 'flex', flexDirection: 'column', gap: 3 }}>
          {entry.conflict && <ConflictBanner name={name} deleted={!entry.onDisk} />}
          {tab === 'definition' ? (
            <>
              {isSpecialType(name) && (
                <Alert severity="info" variant="outlined" sx={{ py: 0.25 }}>
                  <InlineCode text={SPECIAL_NOTES[name] ?? ''} />
                </Alert>
              )}
              {fileBroken && (
                <Alert
                  severity="error"
                  variant="outlined"
                  action={
                    <Button color="inherit" onClick={() => setTab('yaml')} sx={{ whiteSpace: 'nowrap' }}>
                      Fix it in the YAML tab
                    </Button>
                  }
                >
                  <InlineCode text={`\`${entry.file ?? `nodes/${name}.yaml`}\` is not valid YAML, so parts of it could not be read — the form shows the rest. Saving now would write only what you see here.`} />
                </Alert>
              )}
              {problems.length > 0 && <ProblemList problems={problems} />}
              <Section title="Appearance" description="How the node looks in the Library and on the canvas.">
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 3, alignItems: 'flex-start' }}>
                  <Box sx={{ flex: '1 1 380px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2.25 }}>
                    <TextField
                      label="Description"
                      value={doc.description ?? ''}
                      placeholder="One line shown in the Library and in Quick-add"
                      onChange={(e) => setField('description', e.target.value)}
                      fullWidth
                      slotProps={{ inputLabel: { shrink: true } }}
                    />
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, '& > *': { flex: '1 1 200px', minWidth: 0 } }}>
                      <CategoryField value={doc.category} fallback={effectiveCategory(name, { ...doc, category: undefined })} options={categories} onChange={(v) => setField('category', v)} />
                      <IconField value={doc.icon} onChange={(v) => setField('icon', v)} />
                    </Box>
                    <ColorField value={doc.color} fallback={fallbackColor} onChange={(v) => setField('color', v)} />
                  </Box>
                  <Box sx={{ flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: 1, pt: 0.5 }}>
                    <Typography variant="overline" color="text.secondary" sx={{ lineHeight: 1 }}>
                      Preview
                    </Typography>
                    <Box sx={{ px: 0.75 }}>
                      <NodePreview name={name} def={doc} color={color} />
                    </Box>
                  </Box>
                </Box>
              </Section>
              <Section
                title="Definition"
                description="What the AI compiler reads when it builds a node of this type. Plain words or markdown — as precise as you like."
              >
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
                  {CORE_FIELDS.map((f) => (
                    <MarkdownField
                      key={f.key}
                      field={f.key}
                      label={f.label}
                      hint={f.hint}
                      placeholder={f.placeholder}
                      value={doc[f.key]}
                      onChange={(v) => setCore(f.key, v)}
                    />
                  ))}
                </Box>
              </Section>
              <Section title="Default ports" description="The ports a new node of this type starts with. Nodes already in graphs keep their own ports.">
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 3 }}>
                  {(['input', 'output'] as const).map((side) => {
                    const key = side === 'input' ? 'inputs' : 'outputs';
                    return (
                      <PortsEditorFor
                        key={side}
                        side={side}
                        ports={doc[key]}
                        problems={problems}
                        edit={(fn, coalesce) => editPorts(side, fn, coalesce)}
                      />
                    );
                  })}
                </Box>
              </Section>
              <Box ref={usagesRef} sx={{ scrollMarginTop: 16 }}>
                <Section title="Usages" description="Nodes of this type in your graphs — click one to show it.">
                  <Usages type={name} empty={<AddToGraphButton name={name} />} />
                </Section>
              </Box>
            </>
          ) : (
            <YamlTab name={name} doc={doc} showDiskText={fileBroken} onApply={(def) => editNodeType(name, () => def, { coalesce: 'yaml' })} />
          )}
        </Box>
      </Box>
    </Box>
  );
}

function PortsEditorFor({
  side,
  ports,
  problems,
  edit,
}: {
  side: Side;
  ports: PortSpec[] | undefined;
  problems: Diagnostic[];
  edit(fn: (list: PortSpec[]) => PortSpec[], coalesce?: string): void;
}) {
  const key = side === 'input' ? 'inputs' : 'outputs';
  return (
    <PortsEditor
      side={side}
      ports={ports}
      diagnostics={problems}
      onRename={(i, v) => edit((l) => updatePortSpec(l, i, { name: v }), `${key}:${i}:name`)}
      onDescribe={(i, v) => edit((l) => updatePortSpec(l, i, { description: v }), `${key}:${i}:description`)}
      onAdd={() => edit((l) => addPortSpec(l, suggestPortName(l, side === 'input' ? 'in' : 'out')))}
      onRemove={(i) => edit((l) => removePortSpec(l, i))}
      onMove={(from, to) => edit((l) => movePortSpec(l, from, to))}
    />
  );
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

interface HeaderProps {
  name: string;
  entry: DocState<NodeTypeDef>;
  color: string;
  category: string;
  usageCount: number;
  onShowUsages(): void;
  tab: TabId;
  onTab(tab: TabId): void;
  problemCount: number;
  problemLevel: Diagnostic['severity'];
}

function Header({ name, entry, color, category, usageCount, onShowUsages, tab, onTab, problemCount, problemLevel }: HeaderProps) {
  const doc = entry.doc;
  const folder = name.includes('/') ? name.slice(0, name.lastIndexOf('/') + 1) : '';
  const canUndo = useNodeTypeHistory(() => canUndoNodeType(name));
  const canRedo = useNodeTypeHistory(() => canRedoNodeType(name));
  // Re-evaluate when the doc changes too (an external change makes undo possible).
  useStore((s) => s.nodeTypes[name]?.doc);

  return (
    <Box
      component="header"
      sx={(t) => ({
        flexShrink: 0,
        borderBottom: `1px solid ${t.palette.hlg.border}`,
        background: `linear-gradient(180deg, ${tint(color, t.palette.mode === 'dark' ? 0.16 : 0.1)} 0%, ${tint(color, 0)} 100%)`,
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', flexWrap: 'wrap', columnGap: 1.75, rowGap: 1, px: { xs: 2, sm: 3 }, pt: 2, pb: 1, maxWidth: 1000, mx: 'auto' }}>
        <Box
          aria-hidden
          sx={{
            width: 44,
            height: 44,
            flexShrink: 0,
            borderRadius: 1.5,
            bgcolor: color,
            color: readableTextOn(color),
            display: 'grid',
            placeItems: 'center',
            boxShadow: `0 4px 14px ${tint(color, 0.35)}`,
          }}
        >
          <NodeIcon type={name} def={doc} sx={{ fontSize: 26 }} />
        </Box>
        <Box sx={{ flex: '1 1 260px', minWidth: 0 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Typography component="h1" sx={{ fontFamily: monoFont, fontSize: 17, fontWeight: 600, lineHeight: 1.3, wordBreak: 'break-all' }}>
              {folder && (
                <Box component="span" sx={{ color: 'text.secondary', fontWeight: 400 }}>
                  {folder}
                </Box>
              )}
              {lastSegment(name) || name}
            </Typography>
            {entry.dirty && (
              <Chip
                size="small"
                label={entry.onDisk ? 'Unsaved' : 'New — not saved yet'}
                sx={(t) => ({ height: 18, fontSize: 10.5, bgcolor: alpha(t.palette.warning.main, 0.16), color: 'warning.main', fontWeight: 600 })}
              />
            )}
          </Box>
          <Typography variant="body2" sx={{ color: doc.description ? 'text.primary' : 'text.secondary', fontStyle: doc.description ? 'normal' : 'italic', mt: 0.25, fontSize: 12.5 }}>
            {doc.description || 'No description yet'}
          </Typography>
          <Box sx={{ display: 'flex', gap: 0.75, mt: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            <Chip
              size="small"
              variant="outlined"
              label={category}
              icon={<Box component="span" sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: color, ml: '8px !important' }} />}
              aria-label={`Category ${category}`}
            />
            <Chip
              size="small"
              variant="outlined"
              icon={<HubOutlined sx={{ fontSize: '14px !important' }} />}
              label={usageCount === 0 ? 'Not used yet' : usageCount === 1 ? 'Used by 1 node' : `Used by ${usageCount} nodes`}
              onClick={onShowUsages}
              aria-label={usageCount === 0 ? 'Not used yet — show usages' : `Used by ${usageCount === 1 ? '1 node' : `${usageCount} nodes`} — show usages`}
            />
            {isSpecialType(name) && <Chip size="small" label="Built-in special type" sx={{ bgcolor: 'action.hover' }} />}
          </Box>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 0.5, minWidth: 0, maxWidth: '100%', ml: 'auto' }}>
          <Tooltip title="Undo (Ctrl+Z)">
            <span>
              <IconButton aria-label="Undo" disabled={!canUndo} onClick={() => undoNodeType(name)}>
                <UndoIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title="Redo (Ctrl+Shift+Z)">
            <span>
              <IconButton aria-label="Redo" disabled={!canRedo} onClick={() => redoNodeType(name)}>
                <RedoIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
          <AddToGraphButton name={name} />
          <MoreMenu name={name} entry={entry} usageCount={usageCount} />
        </Box>
      </Box>
      <Box sx={{ maxWidth: 1000, mx: 'auto', px: { xs: 1, sm: 2 } }}>
        <Tabs value={tab} onChange={(_, v: TabId) => onTab(v)} aria-label="Node type editor views" sx={{ minHeight: 30 }}>
          <Tab
            value="definition"
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
                Definition
                {problemCount > 0 && (
                  <Box
                    component="span"
                    aria-label={`${problemCount} problems`}
                    sx={(t) => ({ fontSize: 10.5, px: 0.6, borderRadius: 8, bgcolor: alpha(t.palette[problemLevel].main, 0.2), color: `${problemLevel}.main`, fontWeight: 700 })}
                  >
                    {problemCount}
                  </Box>
                )}
              </Box>
            }
            sx={{ minHeight: 30, py: 0.5 }}
          />
          <Tab value="yaml" label="YAML" sx={{ minHeight: 30, py: 0.5 }} />
        </Tabs>
      </Box>
    </Box>
  );
}

/** "Add to graph" split button: the active graph (or the main graph), any graph from the menu. */
function AddToGraphButton({ name }: { name: string }) {
  const activeGraph = useStore((s) => s.activeGraph);
  const main = useStore((s) => s.hlg?.main ?? null);
  const graphNames = useStore((s) => s.graphs);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const names = useMemo(() => Object.keys(graphNames).sort((a, b) => a.localeCompare(b)), [graphNames]);
  const target = activeGraph && hasOwn(graphNames, activeGraph) ? activeGraph : main && hasOwn(graphNames, main) ? main : null;

  const addTo = (graph: string) => {
    requestAddNode({ graph, type: name });
    workbench.openGraph(graph);
  };

  return (
    <>
      <ButtonGroup variant="contained" size="small" aria-label="Add to graph" sx={{ ml: 0.5, boxShadow: 'none' }}>
        <Tooltip title={target ? `Add a ${name} node to ${target}` : 'Open a graph first'}>
          <span>
            <Button
              startIcon={<AddCircleOutlineOutlined />}
              disabled={!target}
              onClick={() => target && addTo(target)}
              aria-label={target ? `Add to graph ${target}` : 'Add to graph'}
              sx={{ whiteSpace: 'nowrap' }}
            >
              Add to {target ? lastSegment(target) : 'graph'}
            </Button>
          </span>
        </Tooltip>
        <Button
          aria-label="Add to another graph"
          aria-haspopup="menu"
          disabled={names.length === 0}
          onClick={(e) => setAnchor(e.currentTarget)}
          sx={{ px: 0.25, minWidth: 0 }}
        >
          <ArrowDropDownIcon sx={{ fontSize: 18 }} />
        </Button>
      </ButtonGroup>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        <Typography variant="overline" color="text.secondary" sx={{ px: 1.5, display: 'block' }}>
          Add a {lastSegment(name)} node to…
        </Typography>
        {names.map((g) => (
          <MenuItem
            key={g}
            onClick={() => {
              setAnchor(null);
              addTo(g);
            }}
          >
            <ListItemIcon>
              <HubOutlined sx={{ fontSize: 16 }} />
            </ListItemIcon>
            <ListItemText slotProps={{ primary: { sx: { fontFamily: monoFont, fontSize: 12.5 } } }}>{g}</ListItemText>
            {g === main && (
              <Typography variant="caption" color="text.secondary" sx={{ ml: 2 }}>
                main
              </Typography>
            )}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

async function promptEntityName(title: string, markdown: string, suggestion: string, action: string): Promise<string | null> {
  const res = await showDialog({ title, markdown, actions: ['Cancel', action], input: { default: suggestion, placeholder: suggestion } });
  if (res.action !== action) return null;
  const to = normalizeEntityInput(res.text ?? '');
  return to === '' ? null : to;
}

/** Names in use (case-insensitively, like the server): taken ones and those pending deletion are free. */
function takenTypeNames(): string[] {
  const s = useStore.getState();
  const pending = new Set(s.pendingDeletes.nodes);
  return Object.keys(s.nodeTypes).filter((n) => !pending.has(n));
}

function uniqueTypeName(base: string): string {
  const taken = new Set(takenTypeNames().map((n) => n.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}${i}`.toLowerCase())) return `${base}${i}`;
}

function MoreMenu({ name, entry, usageCount }: { name: string; entry: DocState<NodeTypeDef>; usageCount: number }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = () => setAnchor(null);

  const rename = async () => {
    close();
    const to = await promptEntityName(
      'Rename node type',
      `New name for \`${name}\`. Nodes using it in every graph are updated. ${NAME_HELP}`,
      name,
      'Rename',
    );
    if (!to || to === name) return;
    // Same rules as the Explorer: the format, and no clash that differs only in letter case.
    const problem = checkName(to, takenTypeNames(), 'node type', { ignore: [name] });
    if (problem) {
      notify(problem, 'error', { title: 'Rename node type' });
      return;
    }
    if (!useStore.getState().renameNodeType(name, to)) notify(`"${to}" is not a valid node type name.`, 'error', { title: 'Rename node type' });
  };

  const duplicate = async () => {
    close();
    const to = await promptEntityName('Duplicate node type', `Name of the copy of \`${name}\`. ${NAME_HELP}`, uniqueTypeName(`${name}-copy`), 'Duplicate');
    if (!to) return;
    const problem = checkName(to, takenTypeNames(), 'node type');
    if (problem) {
      notify(problem, 'error', { title: 'Duplicate node type' });
      return;
    }
    const src = useStore.getState().nodeTypes[name]?.doc ?? entry.doc;
    if (!useStore.getState().createNodeType(to, structuredClone(src))) {
      notify(`"${to}" is not a valid node type name.`, 'error', { title: 'Duplicate node type' });
      return;
    }
    workbench.openNodeType(to);
  };

  const remove = async () => {
    close();
    if (isSpecialType(name)) return; // the menu item is disabled; keep it that way for other callers
    const uses = usageCount === 0 ? 'No graph uses it.' : `**${usageCount === 1 ? '1 node uses' : `${usageCount} nodes use`} it** — they will show an “unknown type” problem.`;
    const res = await showDialog({
      title: 'Delete node type?',
      markdown: `Delete \`${name}\`? ${uses}\n\nThe file is removed from \`nodes/\` when you save (and stays in the git history).`,
      actions: ['Cancel', 'Delete'],
    });
    if (res.action === 'Delete') useStore.getState().deleteNodeType(name);
  };

  const revert = async () => {
    close();
    try {
      await useStore.getState().reloadFromDisk('node', name);
      notify(`Reverted ${name} to the saved version`, 'info');
    } catch (e) {
      notify(`Could not reload ${name}: ${e instanceof Error ? e.message : String(e)}`, 'error', { title: 'Revert failed' });
    }
  };

  const copyYaml = () => {
    close();
    const text = serializeNodeTypeYaml(useStore.getState().nodeTypes[name]?.doc ?? entry.doc);
    navigator.clipboard?.writeText(text).then(
      () => notify('YAML copied to the clipboard', 'success'),
      () => notify('Could not copy to the clipboard', 'error'),
    );
  };

  const item = (icon: ReactNode, label: string, onClick: () => void, opts: { disabled?: boolean; danger?: boolean; hint?: string } = {}) => (
    <MenuItem onClick={onClick} disabled={opts.disabled} sx={opts.danger ? { color: 'error.main' } : undefined}>
      <ListItemIcon sx={opts.danger ? { color: 'error.main' } : undefined}>{icon}</ListItemIcon>
      <ListItemText secondary={opts.hint} slotProps={{ secondary: { sx: { fontSize: 11 } } }}>
        {label}
      </ListItemText>
    </MenuItem>
  );
  const special = isSpecialType(name);

  return (
    <>
      <Tooltip title="More actions">
        <IconButton aria-label="More actions" aria-haspopup="menu" onClick={(e) => setAnchor(e.currentTarget)}>
          <MoreHorizIcon sx={{ fontSize: 18 }} />
        </IconButton>
      </Tooltip>
      <Menu anchorEl={anchor} open={!!anchor} onClose={close} anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}>
        {item(<DriveFileRenameOutlineOutlined fontSize="small" />, 'Rename…', () => void rename(), special ? { disabled: true, hint: 'Built-in types keep their name' } : {})}
        {item(<FileCopyOutlined fontSize="small" />, 'Duplicate…', () => void duplicate())}
        {item(<ContentCopyOutlined fontSize="small" />, 'Copy YAML', copyYaml)}
        {item(<RestoreOutlined fontSize="small" />, 'Discard unsaved changes', () => void revert(), { disabled: !(entry.onDisk && entry.dirty) })}
        <Divider />
        {item(<DeleteOutlined fontSize="small" />, 'Delete…', () => void remove(), special ? { danger: true, disabled: true, hint: 'Built-in types can’t be deleted' } : { danger: true })}
      </Menu>
    </>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <Box component="section" aria-label={title} sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
      <Box sx={(t) => ({ borderBottom: `1px solid ${t.palette.hlg.border}`, pb: 0.75 })}>
        <Typography variant="overline" component="h2" sx={{ color: 'text.primary', fontSize: 11.5 }}>
          {title}
        </Typography>
        {description && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: -0.25 }}>
            {description}
          </Typography>
        )}
      </Box>
      {children}
    </Box>
  );
}

/** Renders `code` spans of a short sentence. */
function InlineCode({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('`') && p.endsWith('`') ? (
          <Box key={i} component="code" sx={{ fontFamily: monoFont, fontSize: '0.92em' }}>
            {p.slice(1, -1)}
          </Box>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/** The most severe level in a list (for colouring summaries). */
function worstSeverity(problems: Diagnostic[]): Diagnostic['severity'] {
  if (problems.some((p) => p.severity === 'error')) return 'error';
  if (problems.some((p) => p.severity === 'warning')) return 'warning';
  return 'info';
}

function ProblemList({ problems }: { problems: Diagnostic[] }) {
  const level = worstSeverity(problems);
  return (
    <Box
      component="ul"
      aria-label="Problems"
      sx={(t) => ({
        listStyle: 'none',
        m: 0,
        p: 1,
        borderRadius: 1,
        border: `1px solid ${alpha(t.palette[level].main, 0.45)}`,
        bgcolor: alpha(t.palette[level].main, 0.06),
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
      })}
    >
      {problems.map((d) => (
        <Box component="li" key={d.id} sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, fontSize: 12.5 }}>
          <LevelIcon level={d.severity} sx={{ fontSize: 16, mt: '1px' }} />
          <Box sx={{ flex: 1 }}>
            {d.message}
            {d.line !== undefined && (
              <Box component="span" sx={{ color: 'text.secondary', ml: 1 }}>
                line {d.line}
              </Box>
            )}
          </Box>
          <Typography variant="caption" color="text.secondary" sx={{ whiteSpace: 'nowrap' }}>
            {d.source === 'agent' ? 'agent' : d.source === 'yaml' ? 'file' : 'check'}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

function ConflictBanner({ name, deleted }: { name: string; deleted: boolean }) {
  const resolve = (choice: 'reload' | 'keep') => {
    useStore
      .getState()
      .resolveConflict('node', name, choice)
      .catch((e: unknown) => notify(`Could not reload ${name}: ${e instanceof Error ? e.message : String(e)}`, 'error', { title: 'Reload failed' }));
  };
  return (
    <Alert
      severity="warning"
      variant="outlined"
      action={
        <Box sx={{ display: 'flex', gap: 0.5 }}>
          <Button color="inherit" onClick={() => resolve('reload')}>
            {deleted ? 'Discard mine' : 'Reload'}
          </Button>
          <Button color="inherit" onClick={() => resolve('keep')}>
            Keep mine
          </Button>
        </Box>
      }
    >
      {deleted
        ? 'This node type was deleted on disk while you had unsaved edits.'
        : 'This node type changed on disk (maybe the agent edited it) while you had unsaved edits.'}
    </Alert>
  );
}
