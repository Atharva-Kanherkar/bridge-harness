import { SCREEN_CONTENT, ScreenHeading } from "./ui/screen";
import { Archive, FolderGit2, FolderOpen, GitBranch, Layers, Plus, Sparkles } from "lucide-react";
import { useMemo } from "react";
import type { ProjectLayout } from "../protocol/generated/protocol";
import type { Project, Session, SessionStatus, Workspace } from "../types";
import { cn } from "@/lib/utils";
import { chatName, chatTimestamp } from "./sidebarChats";
import { Tip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { EMPTY_PROJECT_LAYOUT } from "../projectLayoutRules";
import { buildProjectTree, type CheckoutNode, type GroupNode, type ProjectNode, type StructureNode } from "../projectTree";

// Projects are their own entity, not a second kind of row in the chat rail. This
// screen is where a repo's identity lives: where it is on disk, what branch it is
// on, what is uncommitted, and which agents are working in it. It follows the
// groups the person sorted projects into: a section per top-level group, a
// card per project listing its checkouts, and a card per plain folder.

const CHATS_PER_CARD = 6;
const NO_PROJECTS: readonly Project[] = [];

/** The leaf directory identifies a repo; its ancestors rarely do. Shortening in
 * JS rather than clipping with `direction: rtl`, which reorders a leading slash
 * onto the end and renders `/Users/x/harness` as `Users/x/harness/`. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

function StatusDot({ status }: { status: SessionStatus }) {
  const color = status === "working" ? "bg-success"
    : status === "waiting" ? "bg-warning"
    : status === "failed" ? "bg-destructive"
    : status === "ready" ? "bg-info"
    : "bg-muted-foreground/25";
  return <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", color)} />;
}

export type ProjectsScreenProps = {
  workspaces: Workspace[];
  /** The repositories the workspaces belong to; a project's card wears its name. */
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
};

type CardActions = Pick<ProjectsScreenProps, "activeSessionId" | "busy" | "onOpenSession" | "onNewWorkspaceSession" | "onConnectFolder" | "onArchiveProject">;

const newestFirst = (a: Session, b: Session) => (chatTimestamp(b) ?? 0) - (chatTimestamp(a) ?? 0);

function DiffSummary({ workspace }: { workspace: Workspace }) {
  return workspace.dirtyFiles > 0 ? (
    <>
      <span className="text-warning">{workspace.dirtyFiles} changed</span>
      <span className="text-success">+{workspace.additions}</span>
      <span className="text-destructive">−{workspace.deletions}</span>
    </>
  ) : (
    <span>clean</span>
  );
}

const chatCount = (count: number) => `${count} ${count === 1 ? "chat" : "chats"}`;

function ChatList({ chats, activeSessionId, onOpenSession }: { chats: Session[]; activeSessionId?: string; onOpenSession: (id: string) => void }) {
  const shown = chats.slice(0, CHATS_PER_CARD);
  return (
    <div className="mb-4 mt-3 min-h-0 flex-1 border-t border-border pt-2">
      {shown.map(chat => (
        <Tip key={chat.id} label={chatName(chat)}><RowButton
          tone="muted"
          active={chat.id === activeSessionId}
          onClick={() => onOpenSession(chat.id)}
          className="h-9"
        >
          <StatusDot status={chat.status} />
          <span className="min-w-0 flex-1 truncate">{chatName(chat)}</span>
          <span className="shrink-0 text-caption text-muted-foreground">{chat.status === "working" ? "Working" : chat.status === "waiting" ? "Needs you" : chat.status === "failed" ? "Failed" : ""}</span>
        </RowButton></Tip>
      ))}
      {chats.length > CHATS_PER_CARD && (
        <p className="px-1.5 pt-1 text-caption text-muted-foreground">+{chats.length - CHATS_PER_CARD} more</p>
      )}
      {!chats.length && (
        <p className="px-1.5 text-caption text-muted-foreground">No agents here yet.</p>
      )}
    </div>
  );
}

function WorkspaceActions({ workspace, actions, compact = false }: { workspace: Workspace; actions: CardActions; compact?: boolean }) {
  const { busy, onNewWorkspaceSession, onConnectFolder, onArchiveProject } = actions;
  return (
    <>
      <Button variant="quiet" size="sm"
        disabled={busy}
        onClick={() => onNewWorkspaceSession(workspace.id)}
        aria-label={compact ? `New agent in ${workspace.title}` : undefined}
      >
        <Sparkles size={13} strokeWidth={1.75} aria-hidden="true" /> New agent
      </Button>
      {!workspace.path && (
        <Button variant="quiet" size="sm"
          onClick={() => onConnectFolder(workspace.id)}
        >
          <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" /> Connect folder
        </Button>
      )}
      {onArchiveProject && (
        <Button variant="quiet" size="sm" className="ml-auto"
          disabled={busy}
          onClick={() => onArchiveProject(workspace.id)}
          tooltip={`Archive ${workspace.title} and its chats`}
          aria-label={`Archive project ${workspace.title}`}
        >
          <Archive size={13} strokeWidth={1.75} aria-hidden="true" /> Archive
        </Button>
      )}
    </>
  );
}

/** A plain folder: one workspace, one card. */
function FolderCard({ workspace, chats, actions }: { workspace: Workspace; chats: Session[]; actions: CardActions }) {
  const own = chats.filter(chat => chat.workspaceId === workspace.id).sort(newestFirst);
  return (
    <section data-project-card={workspace.id} className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-4">
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-muted-foreground"><FolderGit2 size={19} strokeWidth={1.6} aria-hidden="true" /></span>
        <Tip label={workspace.title}><h2 className="m-0 min-w-0 flex-1 truncate text-message font-semibold tracking-snug text-foreground">{workspace.title}</h2></Tip>
      </div>

      <Tip label={workspace.path ?? undefined}><p
        className="mt-3 truncate text-caption text-muted-foreground"
      >
        {workspace.path ? shortPath(workspace.path) : "No folder connected"}
      </p></Tip>

      <p className="mt-1 flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
        <GitBranch size={11} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
        <Tip label={workspace.branch ?? undefined}><span className="truncate">{workspace.branch ?? "folder"}</span></Tip>
      </p>
      <p className="mt-2 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
        <span>{chatCount(own.length)}</span>
        <span aria-hidden="true">·</span>
        <DiffSummary workspace={workspace} />
      </p>

      <ChatList chats={own} activeSessionId={actions.activeSessionId} onOpenSession={actions.onOpenSession} />
      <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-border pt-3">
        <WorkspaceActions workspace={workspace} actions={actions} />
      </div>
    </section>
  );
}

/** A repository: its name and folder, then each checkout, main first. */
function ProjectCard({ node, chats, actions }: { node: ProjectNode; chats: Session[]; actions: CardActions }) {
  const ids = new Set(node.checkouts.map(checkout => checkout.workspace.id));
  const own = chats.filter(chat => !!chat.workspaceId && ids.has(chat.workspaceId)).sort(newestFirst);
  const count = (checkout: CheckoutNode) => own.filter(chat => chat.workspaceId === checkout.workspace.id).length;
  return (
    <section data-project-card={node.project.id} className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-4">
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-muted-foreground"><FolderGit2 size={19} strokeWidth={1.6} aria-hidden="true" /></span>
        <Tip label={node.name}><h2 className="m-0 min-w-0 flex-1 truncate text-message font-semibold tracking-snug text-foreground">{node.name}</h2></Tip>
      </div>
      <Tip label={node.project.path}><p className="mt-3 truncate text-caption text-muted-foreground">{shortPath(node.project.path)}</p></Tip>

      <ul aria-label={`Workspaces in ${node.name}`} className="m-0 mt-3 flex list-none flex-col gap-3 border-t border-border p-0 pt-3">
        {node.checkouts.map(checkout => (
          <li key={checkout.key} data-checkout={checkout.workspace.id} className="flex min-w-0 flex-col gap-1">
            <p className="m-0 flex min-w-0 items-center gap-1.5 text-ui text-foreground">
              <GitBranch size={12} strokeWidth={1.6} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <Tip label={checkout.name}><span className="min-w-0 truncate font-medium">{checkout.name}</span></Tip>
              {checkout.main && <span className="shrink-0 text-caption text-muted-foreground">main checkout</span>}
            </p>
            <p className="m-0 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
              <Tip label={checkout.branch ?? undefined}><span className="max-w-40 truncate">{checkout.branch ?? "folder"}</span></Tip>
              <span aria-hidden="true">·</span>
              <span>{chatCount(count(checkout))}</span>
              <span aria-hidden="true">·</span>
              <DiffSummary workspace={checkout.workspace} />
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <WorkspaceActions workspace={checkout.workspace} actions={actions} compact />
            </div>
          </li>
        ))}
      </ul>

      <ChatList chats={own} activeSessionId={actions.activeSessionId} onOpenSession={actions.onOpenSession} />
    </section>
  );
}

function Cards({ nodes, chats, actions }: { nodes: readonly StructureNode[]; chats: Session[]; actions: CardActions }) {
  const cards = nodes.filter((node): node is Exclude<StructureNode, GroupNode> => node.kind !== "group");
  if (!cards.length) return null;
  return (
    <div className="grid grid-cols-1 gap-4 @min-[640px]/projects:grid-cols-2 @min-[960px]/projects:grid-cols-3">
      {cards.map(node => node.kind === "project"
        ? <ProjectCard key={node.key} node={node} chats={chats} actions={actions} />
        : <FolderCard key={node.key} workspace={node.workspace} chats={chats} actions={actions} />)}
    </div>
  );
}

/** A group's heading, its own projects and folders, then its groups. */
function GroupSection({ group, chats, actions }: { group: GroupNode; chats: Session[]; actions: CardActions }) {
  const subgroups = group.children.filter((node): node is GroupNode => node.kind === "group");
  const level = Math.min(6, group.depth + 1);
  const Heading = `h${level}` as "h2";
  const headingId = `project-group-${group.item.id}`;
  return (
    <div role="group" aria-labelledby={headingId} data-project-group={group.item.id} className={cn("flex flex-col gap-3", group.depth === 1 ? "mt-2" : "mt-1")}>
      <Heading id={headingId} className={cn("m-0 flex min-w-0 items-center gap-2 font-semibold tracking-snug", group.depth === 1 ? "text-message text-foreground" : "text-ui text-muted-foreground")}>
        <Layers size={group.depth === 1 ? 15 : 13} strokeWidth={1.6} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 truncate">{group.name}</span>
      </Heading>
      <Cards nodes={group.children} chats={chats} actions={actions} />
      {!group.children.length && <p className="m-0 text-caption text-muted-foreground">No projects in this group yet.</p>}
      {subgroups.length > 0 && (
        <div className="flex flex-col gap-4 border-l border-border pl-4">
          {subgroups.map(subgroup => <GroupSection key={subgroup.key} group={subgroup} chats={chats} actions={actions} />)}
        </div>
      )}
    </div>
  );
}

export function ProjectsScreen({
  workspaces,
  projects = NO_PROJECTS,
  projectLayout = EMPTY_PROJECT_LAYOUT,
  chats,
  activeSessionId,
  busy,
  onOpenSession,
  onNewWorkspace,
  onNewWorkspaceSession,
  onConnectFolder,
  onArchiveProject,
}: ProjectsScreenProps) {
  const tree = useMemo(() => {
    const newest = new Map<string, number>();
    for (const chat of chats) {
      if (!chat.workspaceId) continue;
      newest.set(chat.workspaceId, Math.max(newest.get(chat.workspaceId) ?? Number.NEGATIVE_INFINITY, chatTimestamp(chat) ?? Number.NEGATIVE_INFINITY));
    }
    return buildProjectTree({ layout: projectLayout, projects, workspaces, activity: id => newest.get(id) ?? Number.NEGATIVE_INFINITY });
  }, [chats, projectLayout, projects, workspaces]);
  const actions: CardActions = { activeSessionId, busy, onOpenSession, onNewWorkspaceSession, onConnectFolder, onArchiveProject };
  const groups = tree.filter((node): node is GroupNode => node.kind === "group");
  const loose = tree.filter(node => node.kind !== "group");
  return (
    <div className="@container/projects h-full overflow-y-auto">
      <div className={SCREEN_CONTENT}>
        <ScreenHeading title="Projects" action={
          <Button variant="default" size="sm" className="shrink-0"
            onClick={onNewWorkspace}
          >
            <Plus size={14} strokeWidth={1.9} aria-hidden="true" /> New project
          </Button>
        } />

        {!workspaces.length ? (
          <div className="rounded-xl border border-border bg-card px-6 py-10 text-center">
            <FolderGit2 size={20} strokeWidth={1.5} className="mx-auto mb-3 text-muted-foreground" aria-hidden="true" />
            <p className="m-0 text-ui font-medium text-foreground">No projects yet</p>
            <p className="mx-auto mt-1 max-w-sm text-meta leading-relaxed text-muted-foreground">
              A project connects a repository so agents can read it, branch from it, and open pull requests against it.
            </p>
          </div>
        ) : !groups.length ? (
          <Cards nodes={tree} chats={chats} actions={actions} />
        ) : (
          <div className="flex flex-col gap-6">
            {groups.map(group => <GroupSection key={group.key} group={group} chats={chats} actions={actions} />)}
            {loose.length > 0 && (
              <div role="group" aria-labelledby="project-group-none" data-project-group="" className="mt-2 flex flex-col gap-3">
                <h2 id="project-group-none" className="m-0 text-message font-semibold tracking-snug text-foreground">Not in a group</h2>
                <Cards nodes={loose} chats={chats} actions={actions} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
