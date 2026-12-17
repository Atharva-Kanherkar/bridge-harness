import { useMemo, useState, type ReactNode } from "react";
import { Archive, Bot, FolderOpen, GitBranch, Layers, Plus } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import type { ProjectLayout } from "../protocol/generated/protocol";
import type { Project, Session, SessionStatus, Workspace } from "../types";
import { EMPTY_PROJECT_LAYOUT } from "../projectLayoutRules";
import { buildProjectTree, type CheckoutNode, type GroupNode, type ProjectNode, type StructureNode } from "../projectTree";
import { chatListTime, chatName, chatTimestamp } from "./sidebarChats";
import { HarnessMark } from "./harnessMarks";
import { AppScreen } from "./AppScreen";
import { useNow } from "../useNow";
import { Button } from "@/components/ui/button";
import { Count, MetaLine, SectionHeading } from "@/components/ui/app-page";
import { ListRow } from "@/components/ui/list-row";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

// Projects are their own entity, not a second kind of row in the chat rail. This
// screen is where a repo's identity lives: where it is on disk, what branch it is
// on, what is uncommitted, and which agents are working in it. It follows the
// groups the person sorted projects into: a section per top-level group, and in
// it one entry per project listing its checkouts, and one per plain folder.

const CHATS_SHOWN = 5;
const NO_PROJECTS: readonly Project[] = [];

/** The leaf directory identifies a repo; its ancestors rarely do. Shortening in
 * JS rather than clipping with `direction: rtl`, which reorders a leading slash
 * onto the end and renders `/Users/x/harness` as `Users/x/harness/`. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

/** What a chat is doing, when that is worth saying beside its name. */
const CHAT_STATUS: Partial<Record<SessionStatus, { label: string; dot: string }>> = {
  working: { label: "Working", dot: "bg-success" },
  waiting: { label: "Needs you", dot: "bg-warning" },
  failed: { label: "Failed", dot: "bg-destructive" },
};

export type ProjectsScreenProps = {
  workspaces: Workspace[];
  /** The repositories the workspaces belong to; a project's entry wears its name. */
  projects?: readonly Project[];
  /** Groups and places as core keeps them. Absent: no sections. */
  projectLayout?: ProjectLayout;
  /** Every top-level chat; the screen selects each project's own. */
  chats: Session[];
  activeSessionId?: string;
  busy: boolean;
  onOpenSession: (id: string) => void;
  onNewWorkspace: () => void;
  onNewWorkspaceSession: (workspaceId: string) => void;
  onConnectFolder: (workspaceId: string) => void;
  /** Put the project away with its chats. Absent: no Archive button. */
  onArchiveProject?: (workspaceId: string) => void;
  /** Put a repository away: all of its checkouts and their chats. */
  onArchiveRepository?: (projectId: string) => void;
};

type EntryActions = Pick<ProjectsScreenProps, "activeSessionId" | "busy" | "onOpenSession" | "onNewWorkspaceSession" | "onConnectFolder" | "onArchiveProject" | "onArchiveRepository">;

const newestFirst = (a: Session, b: Session) => (chatTimestamp(b) ?? 0) - (chatTimestamp(a) ?? 0);

export function ProjectsScreen({
  workspaces,
  projects = NO_PROJECTS,
  projectLayout = EMPTY_PROJECT_LAYOUT,
  chats,
  onNewWorkspace,
  ...actions
}: ProjectsScreenProps) {
  const tree = useMemo(() => {
    const newest = new Map<string, number>();
    for (const chat of chats) {
      if (!chat.workspaceId) continue;
      newest.set(chat.workspaceId, Math.max(newest.get(chat.workspaceId) ?? Number.NEGATIVE_INFINITY, chatTimestamp(chat) ?? Number.NEGATIVE_INFINITY));
    }
    return buildProjectTree({ layout: projectLayout, projects, workspaces, activity: id => newest.get(id) ?? Number.NEGATIVE_INFINITY });
  }, [chats, projectLayout, projects, workspaces]);
  const groups = tree.filter((node): node is GroupNode => node.kind === "group");
  const loose = tree.filter(node => node.kind !== "group");
  const single = groups.length === 0 && loose.length === 1;
  return <AppScreen app="projects" actions={<Button onClick={onNewWorkspace}><Plus aria-hidden="true" />New project</Button>}>
    {workspaces.length === 0 && <PaneState icon={APP_GLYPHS.projects} title="No projects yet" action={<Button variant="outline" onClick={onNewWorkspace}><Plus aria-hidden="true" />Add a project</Button>}>
      A project connects a repository so agents can read it, branch from it, and open pull requests against it.
    </PaneState>}
    {workspaces.length > 0 && !single && <ScreenHeading title="Your projects" />}
    {workspaces.length > 0 && (groups.length === 0
      ? <Entries nodes={loose} chats={chats} single={single} actions={actions} />
      : <div className="flex flex-col gap-12">
        {groups.map(group => <GroupSection key={group.key} group={group} chats={chats} actions={actions} />)}
        {loose.length > 0 && <div role="group" aria-labelledby="project-group-none" data-project-group="" className="flex flex-col gap-6">
          <GroupHeading id="project-group-none" depth={1}>Not in a group</GroupHeading>
          <Entries nodes={loose} chats={chats} single={false} actions={actions} />
        </div>}
      </div>)}
  </AppScreen>;
}

function GroupHeading({ id, depth, children }: { id: string; depth: number; children: ReactNode }) {
  const Heading = `h${Math.min(6, depth + 1)}` as "h2";
  return <Heading id={id} className={cn("flex min-w-0 items-center gap-2 font-semibold text-foreground", depth === 1 ? "text-message" : "text-body")}>
    <Layers size={depth === 1 ? 16 : 14} strokeWidth={1.6} className="shrink-0 text-foreground/68" aria-hidden="true" />
    <span className="min-w-0 truncate">{children}</span>
  </Heading>;
}

/** A group's heading, its own projects and folders, then its groups. */
function GroupSection({ group, chats, actions }: { group: GroupNode; chats: Session[]; actions: EntryActions }) {
  const own = group.children.filter(node => node.kind !== "group");
  const subgroups = group.children.filter((node): node is GroupNode => node.kind === "group");
  const headingId = `project-group-${group.item.id}`;
  return <div role="group" aria-labelledby={headingId} data-project-group={group.item.id} className="flex flex-col gap-6">
    <GroupHeading id={headingId} depth={group.depth}>{group.name}</GroupHeading>
    {own.length > 0 && <Entries nodes={own} chats={chats} single={false} actions={actions} />}
    {group.children.length === 0 && <p className="text-ui text-foreground/65">No projects in this group yet.</p>}
    {subgroups.length > 0 && <div className="flex flex-col gap-8 border-l border-foreground/12 pl-5">
      {subgroups.map(subgroup => <GroupSection key={subgroup.key} group={subgroup} chats={chats} actions={actions} />)}
    </div>}
  </div>;
}

/** The projects and folders of one container, two to a row when there is room. */
function Entries({ nodes, chats, single, actions }: { nodes: readonly StructureNode[]; chats: Session[]; single: boolean; actions: EntryActions }) {
  return <div className={cn("grid grid-cols-1 gap-y-12", !single && "gap-x-12 @min-[900px]/main:grid-cols-2")}>
    {nodes.map(node => {
      if (node.kind === "group") return null;
      // A project with one checkout reads like a folder: there is nothing to list.
      const only = node.kind === "folder" ? node.workspace : node.checkouts.length === 1 ? node.checkouts[0].workspace : undefined;
      return only
        ? <WorkspaceEntry key={node.key} id={node.item.id} title={node.name} workspace={only} chats={chats} single={single} actions={actions} />
        : node.kind === "project" && <ProjectEntry key={node.key} node={node} chats={chats} single={single} actions={actions} />;
    })}
  </div>;
}

/** One project or folder: where it is, what it holds, and the chats working in
 *  it. On its own it fills the page; several share it. */
function Entry({ id, title, path, single, actions, detail, chats, activeSessionId, onOpenSession }: {
  id: string;
  title: string;
  path: string | null | undefined;
  single: boolean;
  actions?: ReactNode;
  detail: ReactNode;
  chats: Session[];
} & Pick<EntryActions, "activeSessionId" | "onOpenSession">) {
  const now = useNow(60_000);
  const [all, setAll] = useState(false);
  const shown = all ? chats : chats.slice(0, CHATS_SHOWN);
  const where = path ? <Tip label={path}><span>{shortPath(path)}</span></Tip> : "No folder connected";
  return <section className="min-w-0" aria-label={title} data-project-card={id}>
    {single
      ? <ScreenHeading title={title} description={where} action={actions} className="mb-4" />
      : <SectionHeading title={title} description={where} action={actions} className="mb-3 items-start" />}
    {detail}
    <h3 className={cn("text-body font-semibold text-foreground", single ? "mt-9 mb-1" : "mt-5 mb-1")}>Recent chats<Count>{chats.length}</Count></h3>
    {chats.length === 0 && <p className="py-3 text-ui text-foreground/65">No agents here yet.</p>}
    {shown.map(chat => {
      const status = CHAT_STATUS[chat.status];
      return <ListRow key={chat.id} lead={<HarnessMark harness={chat.harness} size={17} />} title={chatName(chat)} current={chat.id === activeSessionId} onOpen={() => onOpenSession(chat.id)}
        end={<>
          {status && <span className="flex items-center gap-1.5"><span aria-hidden="true" className={cn("size-1.5 rounded-full", status.dot)} />{status.label}</span>}
          <span className="min-w-10 text-right tabular-nums">{chatListTime(chatTimestamp(chat), now)}</span>
        </>} />;
    })}
    {chats.length > CHATS_SHOWN && <Button variant="ghost" className="mt-2" aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? "Show fewer" : `Show all ${chats.length} chats`}</Button>}
  </section>;
}

function DiffSummary({ workspace }: { workspace: Workspace }) {
  return workspace.dirtyFiles > 0
    ? <><span>{workspace.dirtyFiles} changed</span><span className="text-success tabular-nums">+{workspace.additions}</span><span className="text-destructive tabular-nums">−{workspace.deletions}</span></>
    : <span>No changes</span>;
}

/** A plain folder, or a project with one checkout. */
function WorkspaceEntry({ id, title, workspace, chats, single, actions }: {
  id: string;
  title: string;
  workspace: Workspace;
  chats: Session[];
  single: boolean;
  actions: EntryActions;
}) {
  const { busy, onConnectFolder, onNewWorkspaceSession, onArchiveProject } = actions;
  return <Entry id={id} title={title} path={workspace.path} single={single} activeSessionId={actions.activeSessionId} onOpenSession={actions.onOpenSession}
    chats={chats.filter(chat => chat.workspaceId === workspace.id).sort(newestFirst)}
    actions={<>
      {!workspace.path && <Button variant="outline" onClick={() => onConnectFolder(workspace.id)}><FolderOpen aria-hidden="true" />Connect folder</Button>}
      <Button variant="outline" disabled={busy} onClick={() => onNewWorkspaceSession(workspace.id)}><Bot aria-hidden="true" />New agent</Button>
      <MoreMenu label={`More for ${title}`} actions={[
        onArchiveProject && { label: "Archive project", ariaLabel: `Archive project ${title}`, hint: "Puts the project and its chats away", icon: Archive, disabled: busy, onSelect: () => onArchiveProject(workspace.id) },
      ]} />
    </>}
    detail={<MetaLine className="mb-4">
      <GitBranch aria-hidden="true" />
      <Tip label={workspace.branch ?? undefined}><span className="max-w-60 truncate">{workspace.branch ?? "folder"}</span></Tip>
      <span aria-hidden="true" className="mx-1.5 h-3.5 border-r border-foreground/12" />
      <DiffSummary workspace={workspace} />
    </MetaLine>} />;
}

/** A repository with several checkouts: each one's branch and changes, main first. */
function ProjectEntry({ node, chats, single, actions }: { node: ProjectNode; chats: Session[]; single: boolean; actions: EntryActions }) {
  const ids = new Set(node.checkouts.map(checkout => checkout.workspace.id));
  const own = chats.filter(chat => !!chat.workspaceId && ids.has(chat.workspaceId)).sort(newestFirst);
  const { busy, onArchiveRepository } = actions;
  return <Entry id={node.project.id} title={node.name} path={node.project.path} single={single} activeSessionId={actions.activeSessionId} onOpenSession={actions.onOpenSession}
    chats={own}
    actions={onArchiveRepository && <MoreMenu label={`More for ${node.name}`} actions={[
      { label: "Archive project", ariaLabel: `Archive project ${node.name}`, hint: "Puts every checkout and its chats away", icon: Archive, disabled: busy, onSelect: () => onArchiveRepository(node.project.id) },
    ]} />}
    detail={<ul aria-label={`Workspaces in ${node.name}`} className="border-t border-foreground/8">
      {node.checkouts.map(checkout => <li key={checkout.key} data-checkout={checkout.workspace.id} className="border-b border-foreground/8">
        <CheckoutRow checkout={checkout} count={own.filter(chat => chat.workspaceId === checkout.workspace.id).length} actions={actions} />
      </li>)}
    </ul>} />;
}

function CheckoutRow({ checkout, count, actions }: { checkout: CheckoutNode; count: number; actions: EntryActions }) {
  const { busy, onConnectFolder, onNewWorkspaceSession, onArchiveProject } = actions;
  const { workspace, name } = checkout;
  return <ListRow icon={GitBranch} rule="none" title={<Tip label={name}><span>{name}</span></Tip>}
    badge={checkout.main && <span className="text-meta text-foreground/65">main checkout</span>}
    description={<MetaLine>
      <Tip label={checkout.branch ?? undefined}><span className="max-w-40 truncate">{checkout.branch ?? "folder"}</span></Tip>
      <span aria-hidden="true">·</span>
      <span>{count} {count === 1 ? "chat" : "chats"}</span>
      <span aria-hidden="true">·</span>
      <DiffSummary workspace={workspace} />
    </MetaLine>}
    end={<>
      {!workspace.path && <Button variant="outline" onClick={() => onConnectFolder(workspace.id)}><FolderOpen aria-hidden="true" />Connect folder</Button>}
      <Button variant="outline" disabled={busy} aria-label={`New agent in ${name}`} onClick={() => onNewWorkspaceSession(workspace.id)}><Bot aria-hidden="true" />New agent</Button>
      <MoreMenu label={`More for ${name}`} actions={[
        onArchiveProject && { label: "Archive workspace", ariaLabel: `Archive workspace ${name}`, hint: "Puts this checkout and its chats away", icon: Archive, disabled: busy, onSelect: () => onArchiveProject(workspace.id) },
      ]} />
    </>} />;
}
