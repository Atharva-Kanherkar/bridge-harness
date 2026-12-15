import { useState } from "react";
import { Archive, Bot, FolderGit2, FolderOpen, GitBranch, Plus } from "lucide-react";
import type { Session, SessionStatus, Workspace } from "../types";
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
// on, what is uncommitted, and which agents are working in it.

const CHATS_SHOWN = 5;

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

export function ProjectsScreen({
  workspaces,
  chats,
  activeSessionId,
  busy,
  onOpenSession,
  onNewWorkspace,
  onNewWorkspaceSession,
  onConnectFolder,
  onArchiveProject,
}: ProjectsScreenProps) {
  const single = workspaces.length === 1;
  return <AppScreen app="projects" actions={<Button onClick={onNewWorkspace}><Plus aria-hidden="true" />New project</Button>}>
    {workspaces.length === 0 && <PaneState icon={FolderGit2} title="No projects yet" action={<Button variant="outline" onClick={onNewWorkspace}><Plus aria-hidden="true" />Add a project</Button>}>
      A project connects a repository so agents can read it, branch from it, and open pull requests against it.
    </PaneState>}
    {workspaces.length > 1 && <ScreenHeading title="Your projects" />}
    <div className={cn("grid grid-cols-1 gap-y-12", !single && "gap-x-12 @min-[900px]/main:grid-cols-2")}>
      {workspaces.map(workspace => <Project key={workspace.id} workspace={workspace} single={single}
        chats={chats.filter(chat => chat.workspaceId === workspace.id).sort((a, b) => (chatTimestamp(b) ?? 0) - (chatTimestamp(a) ?? 0))}
        activeSessionId={activeSessionId} busy={busy} onOpenSession={onOpenSession} onNewWorkspaceSession={onNewWorkspaceSession} onConnectFolder={onConnectFolder} onArchiveProject={onArchiveProject} />)}
    </div>
  </AppScreen>;
}

/** One project: where it is, its branch and what changed on it, and the chats
 *  working in it. On its own it fills the page; several share it. */
function Project({ workspace, chats, single, activeSessionId, busy, onOpenSession, onNewWorkspaceSession, onConnectFolder, onArchiveProject }: {
  workspace: Workspace;
  chats: Session[];
  single: boolean;
} & Pick<ProjectsScreenProps, "activeSessionId" | "busy" | "onOpenSession" | "onNewWorkspaceSession" | "onConnectFolder" | "onArchiveProject">) {
  const now = useNow(60_000);
  const [all, setAll] = useState(false);
  const shown = all ? chats : chats.slice(0, CHATS_SHOWN);
  const path = workspace.path ? <Tip label={workspace.path}><span>{shortPath(workspace.path)}</span></Tip> : "No folder connected";
  const actions = <>
    {!workspace.path && <Button variant="outline" onClick={() => onConnectFolder(workspace.id)}><FolderOpen aria-hidden="true" />Connect folder</Button>}
    <Button variant="outline" disabled={busy} onClick={() => onNewWorkspaceSession(workspace.id)}><Bot aria-hidden="true" />New agent</Button>
    <MoreMenu label={`More for ${workspace.title}`} actions={[
      onArchiveProject && { label: "Archive project", ariaLabel: `Archive project ${workspace.title}`, hint: "Puts the project and its chats away", icon: Archive, disabled: busy, onSelect: () => onArchiveProject(workspace.id) },
    ]} />
  </>;
  return <section className="min-w-0" aria-label={workspace.title}>
    {single
      ? <ScreenHeading title={workspace.title} description={path} action={actions} className="mb-4" />
      : <SectionHeading title={workspace.title} description={path} action={actions} className="mb-3 items-start" />}
    <MetaLine className="mb-4">
      <GitBranch aria-hidden="true" />
      <Tip label={workspace.branch ?? undefined}><span className="max-w-60 truncate">{workspace.branch ?? "folder"}</span></Tip>
      <span aria-hidden="true" className="mx-1.5 h-3.5 border-r border-foreground/12" />
      {workspace.dirtyFiles > 0
        ? <><span>{workspace.dirtyFiles} changed</span><span className="text-success tabular-nums">+{workspace.additions}</span><span className="text-destructive tabular-nums">−{workspace.deletions}</span></>
        : <span>No changes</span>}
    </MetaLine>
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
