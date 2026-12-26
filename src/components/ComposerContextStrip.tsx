import type { ReactNode } from "react";
import { ChevronDown, FolderGit2, GitBranch, GitFork } from "lucide-react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SwitchTrack } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { SESSION_MODES } from "./SessionModeToggle";
import type { Workspace, WorkspaceSessionKind } from "../types";

export type ComposerContextStripProps = {
  workspaces: Workspace[];
  workspace: Workspace | null;
  worktree: boolean;
  /** A started chat keeps its project, branch and work mode: they show as text. */
  locked: boolean;
  /** A new chat that is starting: the menu waits. */
  disabled?: boolean;
  /** Why the text cannot change, or that the chat's context is still loading. */
  lockReason?: string;
  /** How a started chat runs, shown ahead of where it runs. */
  mode?: WorkspaceSessionKind | null;
  branches: string[];
  /** Git's HEAD name when it differs from the last stored `workspace.branch`. */
  currentBranch?: string | null;
  branchBusy?: boolean;
  branchError?: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onRequestBranches: () => void;
  onSelectBranch: (branch: string) => void;
  onToggleWorktree: () => void;
  /** Drawn at the strip's right end: the new chat's mode switch. */
  trailing?: ReactNode;
};

const ISOLATED_HELP = "This chat uses its own isolated worktree. The project checkout is unchanged.";

function MenuHeading({ children }: { children: ReactNode }) {
  return <p className="px-2.5 pb-0.5 pt-1.5 text-caption text-muted-foreground">{children}</p>;
}

export function ComposerContextStrip({
  workspaces,
  workspace,
  worktree,
  locked,
  disabled = false,
  lockReason = "Project, branch and work mode are fixed after the first message. Pick different ones in a new chat.",
  mode,
  branches,
  currentBranch,
  branchBusy = false,
  branchError,
  onSelectWorkspace,
  onRequestBranches,
  onSelectBranch,
  onToggleWorktree,
  trailing,
}: ComposerContextStripProps) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 300, height: 380 });
  const worktreeAvailable = !!workspace?.projectId;
  const branchAvailable = worktreeAvailable && !worktree;
  const project = workspace?.title ?? "No project";
  const displayedBranch = currentBranch || workspace?.branch || "No branch";
  const location = `${project} / ${displayedBranch}`;

  if (locked) {
    const chatMode = SESSION_MODES.find(item => item.id === mode);
    return <div className="@container/composer-context flex min-h-7 min-w-0 items-center gap-2 px-1 text-caption text-muted-foreground" aria-label="Chat context">
      {chatMode && <Tip label={chatMode.description}>
        <Badge variant="secondary" data-chat-mode={chatMode.id}>
          <chatMode.icon strokeWidth={1.75} aria-hidden="true" />
          {chatMode.label}
        </Badge>
      </Tip>}
      <Tip label={lockReason}>
        <span data-chat-location="" className="flex min-w-0 items-center gap-1">
          <FolderGit2 size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{location}</span>
          {worktree && <span className="shrink-0">· Isolated</span>}
        </span>
      </Tip>
      {trailing && <div className="ml-auto flex shrink-0 items-center">{trailing}</div>}
    </div>;
  }

  return (
    <div className="@container/composer-context flex min-h-7 min-w-0 items-center gap-0.5 text-muted-foreground" aria-label="Chat context">
      <Button
        variant="ghost"
        size="compact"
        ref={menu.triggerRef}
        aria-label={`Project and branch: ${location}${worktree ? ", isolated worktree" : ""}`}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-busy={branchBusy || undefined}
        disabled={disabled}
        tooltip={menu.open ? undefined : location}
        onClick={() => {
          if (!menu.open && branchAvailable && !branchBusy) onRequestBranches();
          menu.toggle();
        }}
        className="min-w-0 max-w-[24rem] shrink"
      >
        <FolderGit2 size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{location}</span>
        {worktree && <span className="shrink-0 @max-md/composer-context:hidden">· Isolated</span>}
        <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
      </Button>
      <MenuPanel controller={menu} label="Project and branch">
        <MenuHeading>Project</MenuHeading>
        {workspaces.map(item => (
          <MenuItem
            key={item.id}
            role="menuitemradio"
            checked={item.id === workspace?.id}
            label={item.title}
            leading={<FolderGit2 size={13} aria-hidden="true" />}
            onClick={() => { if (item.id !== workspace?.id) onSelectWorkspace(item.id); menu.close(); }}
          />
        ))}
        {workspaces.length === 0 && <p className="px-3 py-2 text-caption text-muted-foreground">Add a project to choose a repository for this chat.</p>}
        <MenuSeparator />
        <MenuHeading>Branch</MenuHeading>
        {!branchAvailable ? <>
          <MenuItem label={displayedBranch} role="menuitemradio" checked disabled onClick={() => {}} leading={<GitBranch size={13} aria-hidden="true" />} />
          <p className="px-3 py-2 text-caption text-muted-foreground">{worktree ? ISOLATED_HELP : "Choosing a branch needs a Git repository with at least one commit."}</p>
        </> : <>
          {branchBusy && <SkeletonRows label="Loading branches" rows={3} meta={false} framed={false} density="menu" />}
          {!branchBusy && branchError && <p role="status" aria-live="polite" className="px-3 py-2 text-meta text-destructive">{branchError}</p>}
          {!branchBusy && !branchError && branches.map(branch => (
            <MenuItem
              key={branch}
              role="menuitemradio"
              checked={branch === displayedBranch}
              label={branch}
              leading={<GitBranch size={13} aria-hidden="true" />}
              onClick={() => {
                if (branch !== displayedBranch) onSelectBranch(branch);
                menu.close();
              }}
            />
          ))}
          {!branchBusy && !branchError && branches.length === 0 && (
            <p role="status" className="px-3 py-2 text-meta text-muted-foreground">No local branches</p>
          )}
        </>}
        <MenuSeparator />
        <MenuItem
          role="menuitemcheckbox"
          checked={worktree}
          disabled={!worktreeAvailable}
          label="Isolated worktree"
          hint={worktreeAvailable ? "Give this chat an isolated copy of the project in its own worktree." : "An isolated worktree needs a Git repository with at least one commit."}
          leading={<GitFork size={13} aria-hidden="true" />}
          trailing={<SwitchTrack checked={worktree} />}
          onClick={onToggleWorktree}
        />
      </MenuPanel>
      {trailing && <div className="ml-auto flex shrink-0 items-center pl-2">{trailing}</div>}
    </div>
  );
}
