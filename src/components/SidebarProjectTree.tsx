import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Archive, ChevronRight, Folder, FolderGit2, FolderInput, FolderPlus, GitBranch, Home, Layers, MoreHorizontal, Pencil, Plus, Trash2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import type { ArrangeProjectsParams, CreateProjectGroupParams, ProjectContainer, ProjectItem } from "../protocol/generated/protocol";
import type { Session } from "../types";
import { itemKey, MAX_PROJECT_GROUP_NAME, sameItem } from "../projectLayoutRules";
import {
  ancestorsOf,
  checkoutLabel,
  childrenOf,
  containerItems,
  findNode,
  groupAndDescendants,
  groupOptions,
  sameContainer,
  type CheckoutNode,
  type StructureNode,
  type TreeNode,
} from "../projectTree";
import { useResetOnChange } from "../useResetOnChange";
import { NO_PROJECT_GROUP_KEY, visibleTreeKeys } from "./sidebarChats";
import { NO_TREE_SELECTION, resolveTreeActiveTarget, resolveTreeRowHighlight, type RowHighlight, type TreeSelection } from "./sidebarSelection";

// The rail's Project grouping: groups, then projects and plain folders, then
// each project's checkouts, then chats. The shape comes from `projectTree.ts`;
// this file draws it as an ARIA tree and turns drags, keys and menu picks
// into the calls core answers. It never decides an order on its own: a move
// sends the container's order as it is on screen, with the one item moved.

/** The drag type of a group, project, folder or checkout row. */
export const PROJECT_TREE_DRAG = "application/x-bridge-project-item";

/** What the host can do with the tree. An absent action is not offered. */
export type ProjectTreeActions = {
  arrange?: (params: ArrangeProjectsParams) => void;
  setCollapsed?: (item: ProjectItem, collapsed: boolean) => void;
  /** Resolves to the new group's id, or null when core refused. */
  createGroup?: (params: CreateProjectGroupParams) => Promise<string | null>;
  renameGroup?: (id: string, name: string) => void;
  deleteGroup?: (id: string) => void;
  newChatIn?: (workspaceId: string) => void;
  /** "Archive project": the workspace and its chats, as before. */
  archiveWorkspace?: (workspaceId: string) => void;
  /** "Archive project" on a repository: every checkout and its chats. */
  archiveRepository?: (projectId: string) => void;
};

/** A dialog the tree opens: a group name to ask for, or a group to move into. */
export type TreeDialog =
  | { kind: "create"; parentId: string | null; parentName?: string; /** Move this into the new group. */ moving?: ProjectItem }
  | { kind: "rename"; id: string; name: string }
  | { kind: "move"; node: StructureNode };

type Where = "before" | "after" | "into";
type Draggable = StructureNode | CheckoutNode;

const ICON_PROPS = { size: 12, strokeWidth: 1.7, className: "shrink-0 text-muted-foreground", "aria-hidden": true } as const;

function iconFor(node: TreeNode): LucideIcon {
  if (node.kind === "group") return Layers;
  if (node.kind === "project") return FolderGit2;
  if (node.kind === "checkout") return GitBranch;
  return Folder;
}

type MenuEntry = { label: string; ariaLabel?: string; icon: LucideIcon; onSelect: () => void; destructive?: boolean; separated?: boolean };

const ROW_MENU_WIDTH = 224;

/** A row's own actions, beside its "+". The row shows them on hover and focus. */
function TreeRowMenu({ subject, name, entries }: { subject: string; name: string; entries: MenuEntry[] }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: ROW_MENU_WIDTH, height: 24 + entries.length * 32 });
  if (!entries.length) return null;
  const label = `${subject} actions for ${name}`;
  return (
    <>
      <Button
        ref={menu.triggerRef}
        variant="ghost"
        size="icon-compact"
        onClick={event => { event.stopPropagation(); menu.toggle(); }}
        tooltip={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menu.open}
      >
        <MoreHorizontal strokeWidth={1.7} aria-hidden="true" />
      </Button>
      <MenuPanel controller={menu} label={label}>
        {entries.map(entry => {
          const Icon = entry.icon;
          return (
            <Fragment key={entry.label}>
              {entry.separated && <MenuSeparator />}
              <MenuItem
                label={entry.label}
                ariaLabel={entry.ariaLabel}
                destructive={entry.destructive}
                onClick={() => { menu.close(); entry.onSelect(); }}
                leading={<Icon {...ICON_PROPS} />}
              />
            </Fragment>
          );
        })}
      </MenuPanel>
    </>
  );
}

function TreeRow({
  rowKey,
  parentKey,
  level,
  label,
  branch,
  icon: Icon,
  count,
  folded,
  highlight,
  drop,
  onToggle,
  action,
  drag,
}: {
  rowKey: string;
  parentKey?: string;
  level: number;
  label: string;
  /** A checkout's branch, for the hover: the row has room for its title only. */
  branch?: string | null;
  icon: LucideIcon;
  count: number;
  /** Null for a row with nothing under it: it cannot fold. */
  folded: boolean | null;
  highlight: RowHighlight;
  drop?: Where | null;
  onToggle: () => void;
  action?: ReactNode;
  drag?: {
    onStart: (event: React.DragEvent<HTMLElement>) => void;
    onEnd: () => void;
    onOver?: (event: React.DragEvent<HTMLElement>) => void;
    onDrop?: (event: React.DragEvent<HTMLElement>) => void;
    onMove?: (delta: -1 | 1) => void;
  };
}) {
  const foldable = folded !== null;
  const named = foldable ? (folded ? `Show ${label}` : `Hide ${label}`) : label;
  const selected = highlight === "selected";
  const ancestor = highlight === "ancestor" || drop === "into";
  return (
    <div
      data-tree-row={rowKey}
      data-active={highlight === "none" ? undefined : highlight}
      data-tree-drop-into={drop === "into" ? "" : undefined}
      onDragOver={drag?.onOver}
      onDrop={drag?.onDrop}
      className={cn(
        "group/treerow relative flex h-7 w-full items-center rounded-md pl-2 pr-1 text-left text-ui transition-colors",
        selected
          ? "bg-selection font-medium text-selection-foreground"
          : ancestor
            ? "bg-accent font-medium text-foreground"
            : "text-foreground/90 hover:bg-accent/70 hover:text-foreground",
      )}
    >
      {(drop === "before" || drop === "after") && (
        <span aria-hidden="true" data-tree-drop={drop} className={cn("pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-foreground/70", drop === "before" ? "-top-px" : "-bottom-px")} />
      )}
      <Tip label={branch ? `${named}\n${branch}` : named}>
        <RowButton
          size="bare"
          tone="plain"
          role="treeitem"
          aria-level={level}
          aria-expanded={foldable ? !folded : undefined}
          aria-current={selected ? "page" : undefined}
          aria-description={branch ? `Branch ${branch}` : undefined}
          data-tree-key={rowKey}
          data-tree-parent={parentKey}
          draggable={drag ? true : undefined}
          onDragStart={drag?.onStart}
          onDragEnd={drag?.onEnd}
          onKeyDown={drag?.onMove ? event => {
            if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
            event.preventDefault();
            drag.onMove?.(event.key === "ArrowUp" ? -1 : 1);
          } : undefined}
          aria-keyshortcuts={drag?.onMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          onClick={foldable ? onToggle : undefined}
          className="h-full min-w-0 flex-1"
        >
          <ChevronRight
            size={11}
            strokeWidth={2}
            aria-hidden="true"
            className={cn(
              "shrink-0 transition-transform",
              selected ? "text-selection-foreground/75" : ancestor ? "text-foreground/70" : "text-muted-foreground/60",
              !folded && "rotate-90",
              !foldable && "invisible",
            )}
          />
          <Icon
            size={13}
            strokeWidth={1.5}
            className={cn("shrink-0", selected ? "text-selection-foreground" : ancestor ? "text-foreground" : "text-muted-foreground")}
            aria-hidden="true"
          />
          <span className={cn("min-w-0 truncate text-meta", selected ? "text-selection-foreground" : ancestor ? "text-foreground" : "text-muted-foreground")}>{label}</span>
        </RowButton>
      </Tip>
      {/* No width until the row is hovered or has keyboard focus, or its
          menu is open, so the name has the row at rest. Squeezed rather than
          hidden: a hidden button drops the focus Tab is moving onto it. */}
      {(count > 0 || action) && (
        <span
          data-tree-row-extras=""
          className="flex w-0 shrink-0 items-center gap-0.5 overflow-hidden opacity-0 group-hover/treerow:w-auto group-hover/treerow:opacity-100 group-has-focus-visible/treerow:w-auto group-has-focus-visible/treerow:opacity-100 has-aria-expanded:w-auto has-aria-expanded:opacity-100"
        >
          {count > 0 && <span className="px-1 text-caption tabular-nums text-muted-foreground/60">{count}</span>}
          {action}
        </span>
      )}
    </div>
  );
}

/** Where a drag over a row would land: a group row's middle takes the item
 *  in; its edges, and any other row's halves, put it beside the row. jsdom
 *  lays nothing out, so a zero-height row reads 0 as the middle. */
function whereOver(event: React.DragEvent<HTMLElement>, intoAllowed: boolean): Where {
  const rect = event.currentTarget.getBoundingClientRect();
  const y = event.clientY - rect.top;
  if (!intoAllowed) return y > rect.height / 2 ? "after" : "before";
  if (y < rect.height / 4) return "before";
  if (y > (rect.height * 3) / 4) return "after";
  return "into";
}

export type SidebarProjectTreeProps = {
  tree: StructureNode[];
  /** The chats each workspace lists, filtered, sorted and without the pinned ones. */
  chatsByWorkspace: ReadonlyMap<string, readonly Session[]>;
  /** Chats with no workspace: "No project", always last. */
  loose: readonly Session[];
  /** Chats whose workspace the app does not know, by that workspace's id. */
  unknown: readonly { workspaceId: string; chats: readonly Session[] }[];
  /** A search or a filter is on: folds are ignored and only matches lead anywhere. */
  filtering: boolean;
  /** The search, lower-cased and trimmed. */
  needle: string;
  selection?: TreeSelection;
  /** Rows can be dragged and moved with Option+Arrow (nothing is filtered). */
  movable: boolean;
  actions: ProjectTreeActions;
  openDialog: (dialog: TreeDialog) => void;
  /** Draws a workspace's chats, `level` being their `aria-level`. */
  renderChats: (sectionKey: string, chats: readonly Session[], level: number, parentKey: string) => ReactNode;
};

export function SidebarProjectTree({
  tree,
  chatsByWorkspace,
  loose,
  unknown,
  filtering,
  needle,
  selection = NO_TREE_SELECTION,
  movable,
  actions,
  openDialog,
  renderChats,
}: SidebarProjectTreeProps) {
  // Folds kept here: the rows core does not keep (No project), every row
  // when the host cannot fold, and every row while a search is on, which
  // starts with everything open and forgets its folds when it ends.
  const [localFolds, setLocalFolds] = useState<Set<string>>(() => new Set());
  const [searchFolds, setSearchFolds] = useState<Set<string>>(() => new Set());
  useResetOnChange([filtering], () => setSearchFolds(new Set()));
  const visible = useMemo(
    () => (filtering ? visibleTreeKeys(tree, id => chatsByWorkspace.get(id)?.length ?? 0, needle) : null),
    [filtering, tree, chatsByWorkspace, needle],
  );

  const toggleIn = (set: (update: (current: Set<string>) => Set<string>) => void, key: string) =>
    set(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const isFolded = (key: string, kept?: boolean) => {
    if (filtering) return searchFolds.has(key);
    return kept !== undefined && actions.setCollapsed ? kept : localFolds.has(key);
  };
  const toggle = (key: string, item?: ProjectItem, kept?: boolean) => {
    if (filtering) toggleIn(setSearchFolds, key);
    else if (item && kept !== undefined && actions.setCollapsed) actions.setCollapsed(item, !kept);
    else toggleIn(setLocalFolds, key);
  };

  // The deepest visible row representing the open chat or workspace draft:
  // a workspace draft selects its own row (or a folded ancestor), while an
  // existing chat selects its ChatRow (or a folded ancestor if hidden).
  const activeTarget = useMemo(
    () => resolveTreeActiveTarget(selection, tree, chatsByWorkspace),
    [selection, tree, chatsByWorkspace],
  );
  const activeSessionId = selection.kind === "session" ? selection.sessionId : undefined;
  const looseActive = !!activeSessionId && loose.some(chat => chat.id === activeSessionId);

  const counts = useMemo(() => {
    const out = new Map<string, number>();
    const count = (node: TreeNode): number => {
      const own = node.kind === "folder" || node.kind === "checkout" ? chatsByWorkspace.get(node.workspace.id)?.length ?? 0 : 0;
      const total = childrenOf(node).reduce((sum, child) => sum + count(child), own);
      out.set(node.key, total);
      return total;
    };
    for (const node of tree) count(node);
    return out;
  }, [tree, chatsByWorkspace]);

  // Dragging a structure row. The row starts dragging after the browser has
  // its drag image: changing the list inside dragstart can cancel the drag.
  const [dragged, setDragged] = useState<Draggable | null>(null);
  const [drop, setDrop] = useState<{ key: string; where: Where } | null>(null);
  const dragTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(dragTimer.current), []);
  const endDrag = () => {
    clearTimeout(dragTimer.current);
    setDragged(null);
    setDrop(null);
  };

  /** The arrange a drop of the dragged row at `where` of `target` sends, or
   *  null when core would refuse it or nothing would move. */
  const planDrop = (target: Draggable, where: Where): ArrangeProjectsParams | null => {
    if (!dragged || dragged.key === target.key) return null;
    if (dragged.kind === "checkout") {
      if (target.kind !== "checkout" || where === "into" || !sameContainer(target.container, dragged.container)) return null;
    } else {
      if (target.kind === "checkout") return null;
      // A group never goes inside itself.
      if (dragged.kind === "group" && ancestorsOf(tree, target.key).some(node => node.key === dragged.key)) return null;
      if (where === "into") {
        if (target.kind !== "group") return null;
        const container: ProjectContainer = { kind: "group", id: target.item.id };
        const first = containerItems(tree, container)[0];
        if (first && sameItem(first, dragged.item)) return null;
        return { container, children: [dragged.item] };
      }
    }
    const siblings = containerItems(tree, target.container);
    const rest = siblings.filter(item => !sameItem(item, dragged.item));
    const at = rest.findIndex(item => sameItem(item, target.item)) + (where === "after" ? 1 : 0);
    const children = [...rest.slice(0, at), dragged.item, ...rest.slice(at)];
    if (sameContainer(target.container, dragged.container) && children.every((item, index) => siblings[index] && sameItem(item, siblings[index]))) return null;
    return { container: target.container, children };
  };

  // Option+Up and Option+Down keep focus on the row they moved: moving its
  // element can blur it. Spent on the first render either way, and never taken
  // from a field the person has gone to since.
  const treeRef = useRef<HTMLDivElement>(null);
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const key = refocus.current;
    if (!key) return;
    const row = [...(treeRef.current?.querySelectorAll<HTMLElement>("[data-tree-key]") ?? [])].find(element => element.dataset.treeKey === key);
    if (!row) return;
    refocus.current = null;
    if (!document.activeElement || document.activeElement === document.body) row.focus();
  });
  const moveBy = (node: Draggable, delta: -1 | 1) => {
    if (!actions.arrange) return;
    const siblings = containerItems(tree, node.container);
    const from = siblings.findIndex(item => sameItem(item, node.item));
    const to = from + delta;
    if (from < 0 || to < 0 || to >= siblings.length) return;
    const children = [...siblings];
    children.splice(from, 1);
    children.splice(to, 0, node.item);
    refocus.current = node.key;
    actions.arrange({ container: node.container, children });
  };

  const dragFor = (node: Draggable) => {
    if (!movable || !actions.arrange) return undefined;
    return {
      onStart: (event: React.DragEvent<HTMLElement>) => {
        event.dataTransfer.setData(PROJECT_TREE_DRAG, node.key);
        event.dataTransfer.effectAllowed = "move";
        clearTimeout(dragTimer.current);
        dragTimer.current = setTimeout(() => setDragged(node), 0);
      },
      onEnd: endDrag,
      onOver: dragged ? (event: React.DragEvent<HTMLElement>) => {
        const where = whereOver(event, node.kind === "group" && dragged.kind !== "checkout");
        if (!planDrop(node, where)) {
          setDrop(current => (current ? null : current));
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDrop(current => (current?.key === node.key && current.where === where ? current : { key: node.key, where }));
      } : undefined,
      onDrop: dragged ? (event: React.DragEvent<HTMLElement>) => {
        event.preventDefault();
        const where = drop?.key === node.key ? drop.where : null;
        const plan = where ? planDrop(node, where) : null;
        endDrag();
        if (!plan) return;
        actions.arrange?.(plan);
        // Dropped into a folded group: it opens, so what moved stays in view.
        if (where === "into" && isFolded(node.key, node.collapsed)) toggle(node.key, node.item, node.collapsed);
      } : undefined,
      onMove: (delta: -1 | 1) => moveBy(node, delta),
    };
  };

  const entriesFor = (node: Draggable): { subject: string; entries: MenuEntry[] } => {
    const name = node.name;
    const moveTo: MenuEntry[] = actions.arrange && node.kind !== "checkout"
      ? [{ label: "Move to group…", ariaLabel: `Move ${name} to a group`, icon: FolderInput, onSelect: () => openDialog({ kind: "move", node }) }]
      : [];
    if (node.kind === "group") {
      const id = node.item.id;
      return {
        subject: "Group",
        entries: [
          ...(actions.createGroup ? [{ label: "New subgroup…", ariaLabel: `New group in ${name}`, icon: FolderPlus, onSelect: () => openDialog({ kind: "create", parentId: id, parentName: name }) }] : []),
          ...(actions.renameGroup ? [{ label: "Rename group…", ariaLabel: `Rename group ${name}`, icon: Pencil, onSelect: () => openDialog({ kind: "rename", id, name }) }] : []),
          ...moveTo,
          ...(actions.deleteGroup ? [{ label: "Delete group", ariaLabel: `Delete group ${name}`, icon: Trash2, destructive: true, separated: true, onSelect: () => actions.deleteGroup?.(id) }] : []),
        ],
      };
    }
    if (node.kind === "project") {
      const archiveAll: MenuEntry[] = actions.archiveRepository
        ? [{ label: "Archive project", ariaLabel: `Archive project ${name}`, icon: Archive, separated: moveTo.length > 0, onSelect: () => actions.archiveRepository?.(node.project.id) }]
        : [];
      return { subject: "Project", entries: [...moveTo, ...archiveAll] };
    }
    const workspaceId = node.workspace.id;
    const archive: MenuEntry[] = actions.archiveWorkspace
      ? [node.kind === "folder"
        ? { label: "Archive project", ariaLabel: `Archive project ${name}`, icon: Archive, separated: moveTo.length > 0, onSelect: () => actions.archiveWorkspace?.(workspaceId) }
        : { label: "Archive workspace", ariaLabel: `Archive workspace ${name}`, icon: Archive, onSelect: () => actions.archiveWorkspace?.(workspaceId) }]
      : [];
    return { subject: node.kind === "folder" ? "Project" : "Workspace", entries: [...moveTo, ...archive] };
  };

  /** Where a new chat from this row starts: a workspace, or a project's main checkout. */
  const chatTarget = (node: Draggable): string | undefined => {
    if (node.kind === "folder" || node.kind === "checkout") return node.workspace.id;
    if (node.kind === "project") return (node.checkouts.find(checkout => checkout.main) ?? node.checkouts[0])?.workspace.id;
    return undefined;
  };

  const renderNode = (node: Draggable, parentKey: string | undefined): ReactNode => {
    if (visible && !visible.has(node.key)) return null;
    const kids = childrenOf(node).filter(child => !visible || visible.has(child.key)) as Draggable[];
    const workspaceId = node.kind === "folder" || node.kind === "checkout" ? node.workspace.id : undefined;
    const chats = workspaceId ? chatsByWorkspace.get(workspaceId) ?? [] : [];
    const foldable = kids.length > 0 || chats.length > 0;
    const folded = foldable ? isFolded(node.key, node.collapsed) : null;
    const { subject, entries } = entriesFor(node);
    const target = chatTarget(node);
    const newChat = actions.newChatIn && target;
    return (
      <div key={node.key} role="none" className={node.depth === 1 ? "mb-2 flex flex-col gap-0.5" : "flex flex-col gap-0.5"}>
        <TreeRow
          rowKey={node.key}
          parentKey={parentKey}
          level={node.depth}
          label={node.name}
          branch={node.kind === "checkout" ? checkoutLabel(node.workspace).branch : undefined}
          icon={iconFor(node)}
          count={counts.get(node.key) ?? 0}
          folded={folded}
          highlight={resolveTreeRowHighlight(activeTarget, node.key, folded)}
          drop={drop?.key === node.key ? drop.where : null}
          onToggle={() => toggle(node.key, node.item, node.collapsed)}
          drag={dragFor(node)}
          action={(entries.length > 0 || newChat) && (
            <>
              <TreeRowMenu subject={subject} name={node.name} entries={entries} />
              {newChat && (
                <Button
                  variant="ghost"
                  size="icon-compact"
                  onClick={() => actions.newChatIn?.(target)}
                  tooltip={`New chat in ${node.name}`}
                  aria-label={`New chat in ${node.name}`}
                >
                  <Plus strokeWidth={1.7} aria-hidden="true" />
                </Button>
              )}
            </>
          )}
        />
        {/* One step is the chevron plus its gap, so a child row's chevron and
            a chat's title both start under the parent's icon. */}
        {!folded && foldable && (
          <div role="group" className="flex flex-col gap-0.5 pl-4.75">
            {kids.map(child => renderNode(child, node.key))}
            {workspaceId && chats.length > 0 && renderChats(workspaceId, chats, node.depth + 1, node.key)}
          </div>
        )}
      </div>
    );
  };

  /** A row core does not keep: chats with no workspace, or whose workspace is gone. */
  const renderLoose = (key: string, label: string, icon: LucideIcon, chats: readonly Session[], active: boolean) => {
    if (!chats.length) return null;
    const folded = isFolded(key);
    return (
      <div key={key} role="none" className="mb-2 flex flex-col gap-0.5">
        <TreeRow rowKey={key} level={1} label={label} icon={icon} count={chats.length} folded={folded} highlight={folded && active ? "ancestor" : "none"} onToggle={() => toggle(key)} />
        {!folded && (
          <div role="group" className="flex flex-col gap-0.5 pl-4.75">
            {renderChats(key, chats, 2, key)}
          </div>
        )}
      </div>
    );
  };

  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const current = event.target as HTMLElement;
    if (current.getAttribute("role") !== "treeitem") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    const index = items.indexOf(current);
    if (index < 0) return;
    const expanded = current.getAttribute("aria-expanded");
    let next: HTMLElement | undefined;
    switch (event.key) {
      case "ArrowDown": next = items[index + 1]; break;
      case "ArrowUp": next = items[index - 1]; break;
      case "Home": next = items[0]; break;
      case "End": next = items.at(-1); break;
      case "ArrowRight":
        if (expanded === "false") current.click();
        else if (expanded === "true" && items[index + 1]?.dataset.treeParent === current.dataset.treeKey) next = items[index + 1];
        break;
      case "ArrowLeft":
        if (expanded === "true") current.click();
        else next = items.find(item => item.dataset.treeKey === current.dataset.treeParent);
        break;
      default:
        return;
    }
    event.preventDefault();
    next?.focus();
  };

  return (
    <div
      ref={treeRef}
      role="tree"
      aria-label="Projects"
      className="flex flex-col"
      onKeyDown={onTreeKeyDown}
      onDragLeave={dragged ? event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null);
      } : undefined}
    >
      {tree.map(node => renderNode(node, undefined))}
      {unknown.map(({ workspaceId, chats }) => renderLoose(workspaceId, "Unknown project", Folder, chats, !!activeSessionId && chats.some(chat => chat.id === activeSessionId)))}
      {renderLoose(NO_PROJECT_GROUP_KEY, "No project", Home, loose, looseActive)}
    </div>
  );
}

function GroupNameForm({ initial, title, description, onCancel, onSave }: {
  initial: string;
  title: string;
  description?: string;
  onCancel: () => void;
  onSave: (name: string) => void;
}) {
  const [name, setName] = useState(initial);
  const trimmed = name.trim();
  const save = () => { if (trimmed) onSave(trimmed); };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description && <DialogDescription>{description}</DialogDescription>}
      </DialogHeader>
      <DialogPanel>
        <Input
          value={name}
          autoFocus
          maxLength={MAX_PROJECT_GROUP_NAME}
          aria-label="Group name"
          placeholder="Work"
          onChange={event => setName(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            save();
          }}
        />
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button disabled={!trimmed} onClick={save}>Save</Button>
      </DialogFooter>
    </>
  );
}

function MoveToGroupForm({ node, tree, onCancel, onPick, onNewGroup }: {
  node: StructureNode;
  tree: readonly StructureNode[];
  onCancel: () => void;
  onPick: (container: ProjectContainer) => void;
  onNewGroup?: () => void;
}) {
  // A group cannot go inside itself, so it and the groups inside it are not offered.
  const excluded = node.kind === "group" ? groupAndDescendants(node) : new Set<string>();
  const options: { container: ProjectContainer; label: string; depth: number }[] = [
    { container: { kind: "root" }, label: "Top level", depth: 0 },
    ...groupOptions(tree).filter(group => !excluded.has(group.item.id)).map(group => ({ container: { kind: "group", id: group.item.id } as ProjectContainer, label: group.name, depth: group.depth })),
  ];
  return (
    <>
      <DialogHeader>
        <DialogTitle>Move {node.name} to…</DialogTitle>
        <DialogDescription>Groups only arrange the sidebar. Nothing moves on disk.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div role="listbox" aria-label="Groups" className="flex flex-col gap-0.5">
          {options.map(option => {
            const here = sameContainer(option.container, node.container);
            const Icon = option.depth === 0 ? Home : Layers;
            return (
              <RowButton
                key={option.container.kind === "root" ? "root" : option.container.id}
                role="option"
                aria-selected={here}
                aria-disabled={here || undefined}
                data-move-target={option.container.kind === "root" ? "root" : option.container.id}
                onClick={() => { if (!here) onPick(option.container); }}
                style={{ paddingLeft: `${0.5 + Math.max(0, option.depth - 1) * 0.75}rem` }}
              >
                <Icon size={13} strokeWidth={1.5} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {here && <span className="shrink-0 text-caption text-muted-foreground">Current</span>}
              </RowButton>
            );
          })}
        </div>
      </DialogPanel>
      <DialogFooter>
        {onNewGroup && <Button variant="outline" className="mr-auto" onClick={onNewGroup}><FolderPlus aria-hidden="true" /> New group…</Button>}
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </DialogFooter>
    </>
  );
}

/** The tree's dialogs: naming a group, and choosing where to move something. */
export function ProjectTreeDialogs({ dialog, tree, actions, onClose, onOpen }: {
  dialog: TreeDialog | null;
  tree: readonly StructureNode[];
  actions: ProjectTreeActions;
  onClose: () => void;
  onOpen: (dialog: TreeDialog) => void;
}) {
  // A count, so the same dialog opened twice starts fresh.
  const [opened, setOpened] = useState(0);
  useResetOnChange([dialog], () => setOpened(current => current + 1));
  const create = async (next: Extract<TreeDialog, { kind: "create" }>, name: string) => {
    onClose();
    const parent = next.parentId ? findNode(tree, itemKey({ kind: "group", id: next.parentId })) : undefined;
    const groupId = await actions.createGroup?.(next.parentId ? { name, parentId: next.parentId } : { name });
    if (!groupId) return;
    // A new subgroup shows: its folded parent opens.
    if (parent?.collapsed && actions.setCollapsed) actions.setCollapsed(parent.item, false);
    if (next.moving) actions.arrange?.({ container: { kind: "group", id: groupId }, children: [next.moving] });
  };
  const naming = dialog && (dialog.kind === "create" || dialog.kind === "rename") ? dialog : null;
  const moving = dialog?.kind === "move" ? dialog : null;
  return (
    <>
      <Dialog open={!!naming} onOpenChange={open => { if (!open) onClose(); }}>
        {naming && (
          <DialogContent className="max-w-sm">
            <GroupNameForm
              key={opened}
              initial={naming.kind === "rename" ? naming.name : ""}
              title={naming.kind === "rename" ? "Rename group" : naming.parentName ? `New group in ${naming.parentName}` : "New group"}
              description={naming.kind === "create" ? "A group sorts projects and folders in the sidebar. Nothing moves on disk." : undefined}
              onCancel={onClose}
              onSave={name => {
                if (naming.kind === "create") { void create(naming, name); return; }
                onClose();
                if (name !== naming.name) actions.renameGroup?.(naming.id, name);
              }}
            />
          </DialogContent>
        )}
      </Dialog>
      <Dialog open={!!moving} onOpenChange={open => { if (!open) onClose(); }}>
        {moving && (
          <DialogContent className="max-w-sm">
            <MoveToGroupForm
              key={opened}
              node={moving.node}
              tree={tree}
              onCancel={onClose}
              onPick={container => {
                onClose();
                // At the top level the rest keeps the order on screen: placing
                // only this item would put every unplaced project above it.
                const rest = container.kind === "root" ? containerItems(tree, container) : [];
                actions.arrange?.({ container, children: [moving.node.item, ...rest] });
              }}
              onNewGroup={actions.createGroup ? () => onOpen({ kind: "create", parentId: null, moving: moving.node.item }) : undefined}
            />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
