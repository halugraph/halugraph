/**
 * Canvas context menus (spec §7.3): canvas, node, wire and port. Opened by a right-click WITHOUT
 * pointer travel (a right-drag pans instead) or the keyboard context-menu key. Items that act on the
 * selection say how many nodes they affect.
 */
import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Divider, ListItemIcon, ListItemText, Menu, MenuItem, Typography } from '@mui/material';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import AddCircleOutline from '@mui/icons-material/AddCircleOutlineOutlined';
import AddOutlined from '@mui/icons-material/AddOutlined';
import AttachFileOutlined from '@mui/icons-material/AttachFileOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import DrawOutlined from '@mui/icons-material/DrawOutlined';
import GestureOutlined from '@mui/icons-material/GestureOutlined';
import MicNoneOutlined from '@mui/icons-material/MicNoneOutlined';
import PhotoCameraOutlined from '@mui/icons-material/PhotoCameraOutlined';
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
import { COMMENT_TYPE, isBuiltInType, isMapNode, SUBGRAPH_TYPE, acceptsCustomPorts, attachmentKind, type PortRef, type Side } from '../../../shared';
import { customFlagsKey } from '../../state/customPorts';
import { formatKeybinding } from '../../commands/registry';
import { useStore } from '../../state/store';
import { attachmentCommand, type AttachmentCommandKind } from './attachmentActions';
import { attachmentDisplayName } from './attachmentsView';
import { edgesOf, nodeIndex } from './convert';
import { useEditorUi, useGraphEditor } from './editorContext';
import { useTouch } from './touch';
import { AttachmentKindIcon } from './nodes/Attachments';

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
  /** *(M3)* Run an attachment command (Attach file… / Sketch… / Record audio…) for this one node. */
  runAttachmentCommand(commandId: string, nodeId: string): void;
  /** *(M3)* Open an attachment in the viewer. */
  openAttachment(nodeId: string, name: string): void;
  /** *(M3)* "Draw over it…": the sketch pad with this picture attachment as the background of a new sketch. */
  drawOver(nodeId: string, name: string): void;
}

interface Item {
  id: string;
  label: string;
  icon?: ReactNode;
  keys?: string;
  /** Right-aligned secondary text (e.g. an attachment's role). */
  caption?: string;
  disabled?: boolean;
  danger?: boolean;
  /** Opens a submenu of these items instead of running (click, ArrowRight / Enter). */
  submenu?: Item[];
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
  // (M3) which files exist: a picture whose file is missing cannot be drawn over
  const assets = useStore((s) => (request?.target.kind === 'node' ? s.assets : null));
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
      else if (!isMapNode(doc, node)) items.push({ id: 'open', label: 'Open definition', icon: <OpenInNew />, disabled: !hasType, run: () => actions.openTarget(node.id) });
      items.push(
        { id: 'edit', label: node.type === COMMENT_TYPE ? 'Edit note' : 'Edit action', icon: <EditNoteOutlined />, keys: 'Enter', run: () => actions.editAction(node.id) },
        { id: 'rename', label: 'Rename…', icon: <DriveFileRenameOutline />, keys: 'F2', run: () => actions.renameNode(node.id) },
      );
      if (acceptsCustomPorts(node.type, doc)) {
        items.push(
          DIVIDER,
          { id: 'addInput', label: 'Add input', icon: <AddOutlined />, run: () => actions.addPort(node.id, 'input') },
          { id: 'addOutput', label: 'Add output', icon: <AddOutlined />, run: () => actions.addPort(node.id, 'output') },
        );
      }
      // attachments (M3, spec §12): the commands of the attachments UI, for THIS node; the viewer
      const attach: Item[] = [];
      const commandItem = (kind: AttachmentCommandKind, label: string, icon: ReactNode) => {
        const cmd = attachmentCommand(kind);
        if (cmd) attach.push({ id: kind, label, icon, run: () => actions.runAttachmentCommand(cmd.id, node.id) });
      };
      commandItem('attachFile', 'Attach file…', <AttachFileOutlined />);
      commandItem('sketch', 'Sketch…', <GestureOutlined />);
      commandItem('recordAudio', 'Record audio…', <MicNoneOutlined />);
      commandItem('takePhoto', 'Take photo…', <PhotoCameraOutlined />);
      const list = node.attachments ?? [];
      if (list.length === 1) {
        attach.push({ id: 'openAttachment', label: `Open “${attachmentDisplayName(list[0])}”`, icon: <AttachmentKindIcon attachment={list[0]} fontSize={17} />, run: () => actions.openAttachment(node.id, list[0].name) });
      } else if (list.length > 1) {
        attach.push({
          id: 'openAttachment',
          label: 'Open attachment',
          icon: <AttachFileOutlined />,
          run: () => {},
          submenu: list.map((a, i) => ({
            id: `open:${i}`,
            label: attachmentDisplayName(a),
            caption: a.role === 'embed' ? 'embed' : 'reference',
            icon: <AttachmentKindIcon attachment={a} fontSize={17} />,
            run: () => actions.openAttachment(node.id, a.name),
          })),
        });
      }
      // "Draw over it…": a picture (not a sketch — those are edited from the viewer / Inspector) opens as the
      // background of a NEW sketch; the picture stays attached as it is
      const pictures = list.filter((a) => attachmentKind({ mime: a.mime?.toLowerCase(), file: a.file }) === 'image' && (assets === null || Object.hasOwn(assets, a.file)));
      if (pictures.length === 1) {
        attach.push({ id: 'drawOver', label: `Draw over “${attachmentDisplayName(pictures[0])}”…`, icon: <DrawOutlined />, run: () => actions.drawOver(node.id, pictures[0].name) });
      } else if (pictures.length > 1) {
        attach.push({
          id: 'drawOver',
          label: 'Draw over a picture',
          icon: <DrawOutlined />,
          run: () => {},
          submenu: pictures.map((a, i) => ({ id: `draw:${i}`, label: attachmentDisplayName(a), icon: <AttachmentKindIcon attachment={a} fontSize={17} />, run: () => actions.drawOver(node.id, a.name) })),
        });
      }
      if (attach.length) items.push(DIVIDER, ...attach);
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
      // (maps) every idea has the same two ports
      if (node && isMapNode(doc, node) && !custom) return items;
      // the port a drop on `+` just made is edited like a custom one (a subgraph's mirror follows the edit)
      const fresh = freshPort !== null && freshPort.node === t.port.node && freshPort.side === t.port.side && freshPort.index === t.port.index;
      if (custom || fresh) items.push({ id: 'editPort', label: 'Edit name & description…', icon: <EditNoteOutlined />, run: () => actions.editPort(t.port) });
      else items.push({ id: 'renamePort', label: 'Rename…', icon: <DriveFileRenameOutline />, run: () => actions.renamePort(t.port) });
      if (node && acceptsCustomPorts(node.type, doc)) items.push({ id: 'addPort', label: side === 'input' ? 'Add input' : 'Add output', icon: <AddOutlined />, run: () => actions.addPort(t.port.node, side) });
      if (custom && node && typeKnown && !isBuiltInType(doc, node.type)) {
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

/** *(by touch)* MUI makes menu items lower from 600 px on. */
const TOUCH_ITEMS = { '& .MuiMenuItem-root': { minHeight: 44 } };

function ItemContent({ item, trailing }: { item: Item; trailing?: ReactNode }) {
  const touch = useTouch(useGraphEditor().ui);
  const keys = touch ? undefined : item.keys;
  return (
    <>
      {item.icon && <ListItemIcon sx={{ '& svg': { fontSize: 17 } }}>{item.icon}</ListItemIcon>}
      <ListItemText>{item.label}</ListItemText>
      {(keys || item.caption) && (
        <Typography variant="caption" sx={{ color: 'text.secondary', ml: 3 }}>
          {keys ? formatKeybinding(keys) : item.caption}
        </Typography>
      )}
      {trailing}
    </>
  );
}

/** An item that opens a submenu to its right (click, Enter, ArrowRight); Esc / ArrowLeft go back. */
function SubmenuItem({ item, onCloseAll }: { item: Item; onCloseAll(): void }) {
  const touch = useTouch(useGraphEditor().ui);
  const ref = useRef<HTMLLIElement>(null);
  const [open, setOpen] = useState(false);
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(true);
    }
  };
  return (
    <>
      <MenuItem ref={ref} onClick={() => setOpen(true)} onKeyDown={onKeyDown} aria-haspopup="menu" aria-expanded={open} data-menu-item={item.id} disabled={item.disabled}>
        <ItemContent item={item} trailing={<ChevronRight sx={{ fontSize: 17, ml: 2, mr: -0.5, color: 'text.secondary' }} />} />
      </MenuItem>
      {open && (
        <Menu
          open
          anchorEl={ref.current}
          onClose={() => {
            setOpen(false);
            // back to the parent item (the submenu's FocusTrap restores it too, but after its exit transition)
            requestAnimationFrame(() => ref.current?.focus());
          }}
          anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'left' }}
          transitionDuration={{ enter: 80, exit: 40 }}
          slotProps={{ list: { 'aria-label': item.label, dense: !touch, sx: touch ? TOUCH_ITEMS : undefined } }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              setOpen(false);
              ref.current?.focus();
            }
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {(item.submenu ?? []).map((sub) => (
            <MenuItem
              key={sub.id}
              disabled={sub.disabled}
              data-menu-item={sub.id}
              onClick={() => {
                setOpen(false);
                onCloseAll();
                sub.run();
              }}
            >
              <ItemContent item={sub} />
            </MenuItem>
          ))}
        </Menu>
      )}
    </>
  );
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
  const touch = useTouch(useGraphEditor().ui);
  return (
    <Menu
      open={request !== null && items.length > 0}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={request ? { left: request.anchor.x, top: request.anchor.y } : undefined}
      transitionDuration={{ enter: 80, exit: 40 }}
      slotProps={{
        list: { 'aria-label': title, dense: !touch, sx: touch ? TOUCH_ITEMS : undefined },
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
        ) : item.submenu ? (
          <SubmenuItem key={item.id} item={item} onCloseAll={onClose} />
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
            <ItemContent item={item} />
          </MenuItem>
        ),
      )}
    </Menu>
  );
}
