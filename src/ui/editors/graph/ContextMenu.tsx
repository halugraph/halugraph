/**
 * Canvas context menus (spec §7.3): canvas, node, wire and port. Opened by a right-click WITHOUT
 * pointer travel (a right-drag pans instead) or the keyboard context-menu key. Items that act on the
 * selection say how many nodes they affect.
 */
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { Divider, ListItemIcon, ListItemText, Menu, MenuItem, Typography } from '@mui/material';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import AddCircleOutline from '@mui/icons-material/AddCircleOutlineOutlined';
import AddOutlined from '@mui/icons-material/AddOutlined';
import BookmarkAddOutlined from '@mui/icons-material/BookmarkAddOutlined';
import AutoFixHighOutlined from '@mui/icons-material/AutoFixHighOutlined';
import ContentCopyOutlined from '@mui/icons-material/ContentCopyOutlined';
import ContentPasteOutlined from '@mui/icons-material/ContentPasteOutlined';
import DeleteOutline from '@mui/icons-material/DeleteOutlined';
import DriveFileRenameOutline from '@mui/icons-material/DriveFileRenameOutline';
import EditNoteOutlined from '@mui/icons-material/EditNoteOutlined';
import FitScreenOutlined from '@mui/icons-material/FitScreenOutlined';
import LinkOffOutlined from '@mui/icons-material/LinkOffOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import RemoveCircleOutline from '@mui/icons-material/RemoveCircleOutlineOutlined';
import SelectAllOutlined from '@mui/icons-material/SelectAllOutlined';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import ViewQuiltOutlined from '@mui/icons-material/ViewQuiltOutlined';
import { COMMENT_TYPE, SPECIAL_TYPES, SUBGRAPH_TYPE, acceptsCustomPorts, type PortRef, type Side } from '../../../shared';
import { customFlagsKey } from '../../state/customPorts';
import { formatKeybinding } from '../../commands/registry';
import { useStore } from '../../state/store';
import { edgesOf, nodeIndex } from './convert';
import { useEditorUi } from './editorContext';

export type MenuTarget =
  | { kind: 'canvas' }
  | { kind: 'node'; nodeId: string }
  | { kind: 'edge'; edgeId: string }
  | { kind: 'port'; port: PortRef };

export interface MenuRequest {
  target: MenuTarget;
  /** Client coordinates. */
  anchor: { x: number; y: number };
}

/** Everything a menu item can do (implemented by the canvas). */
export interface MenuActions {
  addNode(): void;
  paste(): void;
  selectAll(): void;
  fitView(): void;
  tidy(): void;
  openTarget(nodeId: string): void;
  editAction(nodeId: string): void;
  renameNode(nodeId: string): void;
  duplicate(): void;
  copy(): void;
  deleteSelection(): void;
  disconnectNode(nodeId: string): void;
  extract(): void;
  askAgent(nodeId: string): void;
  deleteEdge(edgeId: string): void;
  disconnectPort(port: PortRef): void;
  renamePort(port: PortRef): void;
  removePort(port: PortRef): void;
  /** Same as a click on the node's `+` of that side (spec §7.3). */
  addPort(nodeId: string, side: Side): void;
  /** Open the inline name + description editor of a port. */
  editPort(port: PortRef): void;
  /** "Add to node type defaults". */
  promotePort(port: PortRef): void;
}

interface Item {
  id: string;
  label: string;
  icon?: ReactNode;
  keys?: string;
  disabled?: boolean;
  danger?: boolean;
  run(): void;
}

const DIVIDER = '-' as const;

function useMenuItems(graph: string, request: MenuRequest | null, actions: MenuActions): Array<Item | typeof DIVIDER> {
  // subscribe only while open: a closed menu must not re-render on every drag frame
  const open = request !== null;
  const doc = useStore((s) => (open ? s.graphs[graph]?.doc : undefined));
  const selection = useStore((s) => (open ? s.selection : null));
  const hasType = useStore((s) => (request?.target.kind === 'node' && doc ? !!s.nodeTypes[nodeIndex(doc).get(request.target.nodeId)?.type ?? ''] : false));
  const customKey = useStore((s) => (request?.target.kind === 'port' ? customFlagsKey(s, graph, request.target.port.node) : ''));
  const typeKnown = useStore((s) => (request?.target.kind === 'port' && doc ? Object.hasOwn(s.nodeTypes, nodeIndex(doc).get(request.target.port.node)?.type ?? '') : false));
  const freshPort = useEditorUi((s) => s.freshPort);
  if (!request || !doc) return [];
  const t = request.target;
  const selectedNodes = selection?.graph === graph ? selection.nodes : [];
  switch (t.kind) {
    case 'canvas':
      return [
        { id: 'add', label: 'Add node…', icon: <AddCircleOutline />, keys: 'Space', run: actions.addNode },
        { id: 'paste', label: 'Paste', icon: <ContentPasteOutlined />, keys: 'Ctrl+V', run: actions.paste },
        DIVIDER,
        { id: 'selectAll', label: 'Select all', icon: <SelectAllOutlined />, keys: 'Ctrl+A', disabled: doc.nodes.length === 0, run: actions.selectAll },
        { id: 'fit', label: 'Fit view', icon: <FitScreenOutlined />, keys: 'F', run: actions.fitView },
        { id: 'tidy', label: selectedNodes.length >= 2 ? 'Tidy up selection' : 'Tidy up', icon: <ViewQuiltOutlined />, disabled: doc.nodes.length === 0, run: actions.tidy },
      ];
    case 'node': {
      const node = nodeIndex(doc).get(t.nodeId);
      if (!node) return [];
      const many = selectedNodes.length > 1 && selectedNodes.includes(t.nodeId) ? selectedNodes.length : 1;
      const plural = many > 1 ? ` ${many} nodes` : '';
      const wired = edgesOf(doc).some((e) => e.source.node === node.id || e.target.node === node.id);
      const items: Array<Item | typeof DIVIDER> = [];
      if (node.type === SUBGRAPH_TYPE) items.push({ id: 'open', label: 'Open subgraph', icon: <AccountTreeOutlined />, disabled: !node.graph, run: () => actions.openTarget(node.id) });
      else items.push({ id: 'open', label: 'Open definition', icon: <OpenInNew />, disabled: !hasType, run: () => actions.openTarget(node.id) });
      items.push(
        { id: 'edit', label: node.type === COMMENT_TYPE ? 'Edit note' : 'Edit action', icon: <EditNoteOutlined />, keys: 'Enter', run: () => actions.editAction(node.id) },
        { id: 'rename', label: 'Rename…', icon: <DriveFileRenameOutline />, keys: 'F2', run: () => actions.renameNode(node.id) },
      );
      if (acceptsCustomPorts(node.type)) {
        items.push(
          DIVIDER,
          { id: 'addInput', label: 'Add input', icon: <AddOutlined />, run: () => actions.addPort(node.id, 'input') },
          { id: 'addOutput', label: 'Add output', icon: <AddOutlined />, run: () => actions.addPort(node.id, 'output') },
        );
      }
      items.push(
        DIVIDER,
        { id: 'duplicate', label: `Duplicate${plural}`, icon: <ContentCopyOutlined />, keys: 'Ctrl+D', run: actions.duplicate },
        { id: 'copy', label: `Copy${plural}`, icon: <ContentCopyOutlined />, keys: 'Ctrl+C', run: actions.copy },
        { id: 'disconnect', label: 'Disconnect all', icon: <LinkOffOutlined />, disabled: !wired, run: () => actions.disconnectNode(node.id) },
        { id: 'extract', label: many > 1 ? `Extract${plural} to subgraph…` : 'Extract to subgraph…', icon: <AccountTreeOutlined />, keys: 'Ctrl+G', run: actions.extract },
        { id: 'ask', label: 'Ask agent about this node…', icon: <SmartToyOutlined />, run: () => actions.askAgent(node.id) },
        DIVIDER,
        { id: 'delete', label: `Delete${plural}`, icon: <DeleteOutline />, keys: 'Delete', danger: true, run: actions.deleteSelection },
      );
      return items;
    }
    case 'edge':
      return [{ id: 'deleteEdge', label: 'Delete wire', icon: <DeleteOutline />, keys: 'Delete', danger: true, run: () => actions.deleteEdge(t.edgeId) }];
    case 'port': {
      const node = nodeIndex(doc).get(t.port.node);
      const port = (t.port.side === 'input' ? node?.inputs : node?.outputs)?.[t.port.index];
      if (!port) return [];
      const wires = edgesOf(doc).filter((e) =>
        t.port.side === 'input' ? e.target.node === t.port.node && e.target.index === t.port.index : e.source.node === t.port.node && e.source.index === t.port.index,
      ).length;
      const [ins = '', outs = ''] = customKey.split('|');
      const custom = (t.port.side === 'input' ? ins : outs)[t.port.index] === '1';
      const side = t.port.side;
      const items: Array<Item | typeof DIVIDER> = [
        { id: 'disconnectPort', label: wires > 1 ? `Disconnect ${wires} wires` : 'Disconnect', icon: <LinkOffOutlined />, disabled: wires === 0 && port.connection.length === 0, run: () => actions.disconnectPort(t.port) },
      ];
      // the port a drop on `+` just made is edited like a custom one (a subgraph's mirror follows the edit)
      const fresh = freshPort !== null && freshPort.node === t.port.node && freshPort.side === t.port.side && freshPort.index === t.port.index;
      if (custom || fresh) items.push({ id: 'editPort', label: 'Edit name & description…', icon: <EditNoteOutlined />, run: () => actions.editPort(t.port) });
      else items.push({ id: 'renamePort', label: 'Rename…', icon: <DriveFileRenameOutline />, run: () => actions.renamePort(t.port) });
      if (node && acceptsCustomPorts(node.type)) items.push({ id: 'addPort', label: side === 'input' ? 'Add input' : 'Add output', icon: <AddOutlined />, run: () => actions.addPort(t.port.node, side) });
      if (custom && node && typeKnown && !(SPECIAL_TYPES as readonly string[]).includes(node.type)) {
        items.push({ id: 'promotePort', label: 'Add to node type defaults', icon: <BookmarkAddOutlined />, disabled: port.name.trim() === '', run: () => actions.promotePort(t.port) });
      }
      items.push(DIVIDER, { id: 'removePort', label: 'Remove port', icon: <RemoveCircleOutline />, danger: true, run: () => actions.removePort(t.port) });
      return items;
    }
  }
}

function menuTitle(graph: string, request: MenuRequest | null): string {
  if (!request) return '';
  const t = request.target;
  switch (t.kind) {
    case 'canvas':
      return `Graph ${graph}`;
    case 'node':
      return `Node ${t.nodeId}`;
    case 'edge':
      return 'Wire';
    case 'port':
      return `${t.port.side === 'input' ? 'Input' : 'Output'} port`;
  }
}

/** The context menu of a canvas target (closed while `request` is null or has no items). */
export function CanvasContextMenu({
  graph,
  request,
  actions,
  onClose,
  onBackdropRightDown,
}: {
  graph: string;
  request: MenuRequest | null;
  actions: MenuActions;
  onClose(): void;
  /** Right button pressed outside the open menu (the canvas closes it and may open one there). */
  onBackdropRightDown?(point: { x: number; y: number }): void;
}) {
  const items = useMenuItems(graph, request, actions);
  const title = menuTitle(graph, request);
  return (
    <Menu
      open={request !== null && items.length > 0}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={request ? { left: request.anchor.x, top: request.anchor.y } : undefined}
      transitionDuration={{ enter: 80, exit: 40 }}
      slotProps={{
        list: { 'aria-label': title, dense: true },
        backdrop: {
          onPointerDown: (e: ReactPointerEvent) => {
            if (e.button !== 2) return;
            e.preventDefault();
            if (onBackdropRightDown) onBackdropRightDown({ x: e.clientX, y: e.clientY });
            else onClose();
          },
        },
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <Typography variant="overline" component="li" role="presentation" sx={{ display: 'block', px: 1.75, pt: 0.25, color: 'text.secondary', lineHeight: 2 }}>
        {title}
      </Typography>
      {items.map((item, i) =>
        item === DIVIDER ? (
          <Divider key={`d${i}`} sx={{ my: 0.5 }} />
        ) : (
          <MenuItem
            key={item.id}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              item.run();
            }}
            sx={item.danger ? { color: 'error.main', '& .MuiListItemIcon-root': { color: 'error.main' } } : undefined}
            data-menu-item={item.id}
          >
            {item.icon && <ListItemIcon sx={{ '& svg': { fontSize: 17 } }}>{item.icon}</ListItemIcon>}
            <ListItemText>{item.label}</ListItemText>
            {item.keys && (
              <Typography variant="caption" sx={{ color: 'text.secondary', ml: 3 }}>
                {formatKeybinding(item.keys)}
              </Typography>
            )}
          </MenuItem>
        ),
      )}
    </Menu>
  );
}
