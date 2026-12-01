import type { ReactNode } from "react";
import { Bot, ChevronDown, FolderGit2, GitBranch, GitFork, Plus } from "lucide-react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import type { AgentDefinition, Workspace } from "../types";
import type { AgentShortcutCandidate } from "../agentMention";
import { StartWorkerMenu } from "./StartWorkerMenu";

export type ComposerContextStripProps = {
  workspaces: Workspace[];
  workspace: Workspace | null;
  worktree: boolean;
  /** Existing chats keep their checkout; menus still explain the restriction. */
  locked: boolean;
  lockReason?: string;
  onNewChat?: () => void;
  branches: string[];
  /** Git's HEAD name when it differs from the last stored `workspace.branch`. */
  currentBranch?: string | null;
  branchBusy?: boolean;
  branchError?: string | null;
  onSelectWorkspace: (workspaceId: string) => void;
  onRequestBranches: () => void;
  onSelectBranch: (branch: string) => void;
  onToggleWorktree: () => void;
  /** Enabled worker agents a new chat can start with. */
  agents?: AgentDefinition[];
  agent?: AgentDefinition | null;
  onSelectAgent?: (agent: AgentDefinition | null) => void;
  /** Opens the Agents page to create one. */
  onCreateAgent?: () => void;
  /** Agents `#agent` can reach in this chat. Given only where it works; adds "Start a worker". */
  workerCandidates?: AgentShortcutCandidate[];
  onStartWorker?: (candidate: AgentShortcutCandidate) => void;
  /** Drawn at the strip's right end, from a medium width up: the composer's key hints. */
  trailing?: ReactNode;
};

function ContextHelp({ text, onNewChat }: { text: string; onNewChat?: () => void }) {
  return <>
    <p className="px-3 py-2 text-caption text-muted-foreground">{text}</p>
    {onNewChat && <>
      <MenuSeparator />
      <MenuItem label="New chat with different settings…" leading={<Plus size={13} aria-hidden="true" />} onClick={onNewChat} />
    </>}
  </>;
}

export function ComposerContextStrip({
  workspaces,
  workspace,
  worktree,
  locked,
  lockReason = "Project and work mode are fixed after the first message. Choose different settings in a new chat.",
  onNewChat,
  branches,
  currentBranch,
  branchBusy = false,
  branchError,
  onSelectWorkspace,
  onRequestBranches,
  onSelectBranch,
  onToggleWorktree,
  agents = [],
  agent = null,
  onSelectAgent,
  onCreateAgent,
  workerCandidates = [],
  onStartWorker,
  trailing,
}: ComposerContextStripProps) {
  const repoMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const branchMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const agentMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const worktreeMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const showStartWorker = !!onStartWorker && workerCandidates.length > 0;
  const worktreeAvailable = !!workspace?.projectId;
  const branchAvailable = worktreeAvailable && !worktree;
  const displayedBranch = currentBranch || workspace?.branch || "No branch";

  return (
    // Buttons do not shrink by default, so in a narrow column (the dock open
    // beside the chat) the chips ran past the composer and drew over the
    // pane next to it. The named chips shrink and truncate instead.
    <div className="@container/composer-context flex min-h-7 min-w-0 items-center gap-0.5 text-muted-foreground" aria-label="Chat context">
      <Button
        variant="quiet"
        size="xs"
        ref={repoMenu.triggerRef}
        aria-haspopup="menu"
        aria-expanded={repoMenu.open}
        tooltip={repoMenu.open ? undefined : workspace?.title ?? "No project"}
        onClick={repoMenu.toggle}
        className="min-w-0 max-w-[16rem] shrink"
      >
        <FolderGit2 size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{workspace?.title ?? "No project"}</span>
        <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
      </Button>
      <MenuPanel controller={repoMenu} label="Repository">
        {(locked ? workspace ? [workspace] : [] : workspaces).map(item => (
          <MenuItem
            key={item.id}
            role="menuitemradio"
            checked={item.id === workspace?.id}
            disabled={locked}
            label={item.title}
            leading={<FolderGit2 size={13} aria-hidden="true" />}
            onClick={() => { onSelectWorkspace(item.id); repoMenu.close(); }}
          />
        ))}
        {locked && <ContextHelp text={lockReason} onNewChat={onNewChat ? () => { repoMenu.close(); onNewChat(); } : undefined} />}
        {!locked && workspaces.length === 0 && <ContextHelp text="Add a project to choose a repository for this chat." />}
      </MenuPanel>

      <Button
        variant="quiet"
        size="xs"
        ref={branchMenu.triggerRef}
        aria-haspopup="menu"
        aria-expanded={branchMenu.open}
        aria-busy={branchBusy || undefined}
        tooltip={branchMenu.open ? undefined : displayedBranch}
        onClick={() => {
          if (!locked && branchAvailable && !branchBusy) onRequestBranches();
          branchMenu.toggle();
        }}
        className="min-w-0 max-w-[16rem] shrink"
      >
        <GitBranch size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{displayedBranch}</span>
        <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
      </Button>
      <MenuPanel controller={branchMenu} label="Branch">
        {locked || !branchAvailable ? <>
          <MenuItem label={displayedBranch} role="menuitemradio" checked disabled onClick={() => {}} leading={<GitBranch size={13} aria-hidden="true" />} />
          <ContextHelp
            text={locked ? "This chat keeps its current checkout. Branch switching requires the chats and terminal using that checkout to be stopped." : worktree ? "This chat uses its own isolated worktree. The project checkout is unchanged." : "Connect a Git repository to choose a branch."}
            onNewChat={locked && onNewChat ? () => { branchMenu.close(); onNewChat(); } : undefined}
          />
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
                branchMenu.close();
              }}
            />
          ))}
          {!branchBusy && !branchError && branches.length === 0 && (
            <p role="status" className="px-3 py-2 text-meta text-muted-foreground">No local branches</p>
          )}
        </>}
      </MenuPanel>

      <Button
        variant="quiet"
        size="xs"
        ref={worktreeMenu.triggerRef}
        aria-label={worktree ? "Work mode: Isolated worktree" : "Work mode: Work on branch"}
        aria-haspopup="menu"
        aria-expanded={worktreeMenu.open}
        tooltip={worktreeMenu.open ? undefined : worktree ? "Isolated worktree" : "Work on branch"}
        onClick={worktreeMenu.toggle}
      >
        <GitFork size={13} strokeWidth={1.7} aria-hidden="true" />
        <span className="hidden @xl/composer-context:inline">{worktree ? "Isolated worktree" : "Work on branch"}</span>
        <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
      </Button>
      <MenuPanel controller={worktreeMenu} label="Work mode">
        {[false, true].map(isolated => <MenuItem
          key={String(isolated)}
          label={isolated ? "Isolated worktree" : "Work on branch"}
          role="menuitemradio"
          checked={worktree === isolated}
          disabled={locked || !worktreeAvailable}
          leading={<GitFork size={13} aria-hidden="true" />}
          onClick={() => {
            if (isolated !== worktree) onToggleWorktree();
            worktreeMenu.close();
          }}
        />)}
        <ContextHelp
          text={locked ? lockReason : !worktreeAvailable ? "Connect a Git repository to create an isolated worktree." : "Use the project checkout, or give this chat an isolated copy in its own worktree."}
          onNewChat={locked && onNewChat ? () => { worktreeMenu.close(); onNewChat(); } : undefined}
        />
      </MenuPanel>

      {onSelectAgent && <>
        <Button
          variant="quiet"
          size="xs"
          ref={agentMenu.triggerRef}
          aria-label={`Agent: ${agent?.name ?? "None"}`}
          aria-haspopup="menu"
          aria-expanded={agentMenu.open}
          tooltip={agentMenu.open ? undefined : agent?.name ?? "No agent"}
          onClick={agentMenu.toggle}
          className="ml-auto min-w-0 max-w-[12rem] shrink"
        >
          <Bot size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
          {/* "No agent" is the default; spelling it out only crowded the row. */}
          {agent && <span className="hidden min-w-0 truncate @xl/composer-context:inline">{agent.name}</span>}
          <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
        </Button>
        <MenuPanel controller={agentMenu} label="Agent">
          <MenuItem
            label="No agent"
            role="menuitemradio"
            checked={!agent}
            leading={<Bot size={13} aria-hidden="true" />}
            onClick={() => { onSelectAgent(null); agentMenu.close(); }}
          />
          {agents.map(item => <MenuItem
            key={item.id ?? item.name}
            label={item.name}
            role="menuitemradio"
            checked={item.id === agent?.id}
            disabled={locked}
            leading={<Bot size={13} aria-hidden="true" />}
            onClick={() => { onSelectAgent(item); agentMenu.close(); }}
          />)}
          {onCreateAgent && <>
            <MenuSeparator />
            <MenuItem label="New agent…" leading={<Plus size={13} aria-hidden="true" />} onClick={() => { agentMenu.close(); onCreateAgent(); }} />
          </>}
          <ContextHelp text={agents.length === 0 ? "No agents are enabled. Create one in Settings." : "Start this chat with one of your agents instead of the orchestrator."} />
        </MenuPanel>
      </>}
      {showStartWorker && <StartWorkerMenu candidates={workerCandidates} onPick={onStartWorker} className="ml-auto min-w-0 shrink overflow-hidden" />}
      {trailing && <div className={cn("hidden shrink-0 items-center pl-2 @xl/composer-context:flex", !onSelectAgent && !showStartWorker && "ml-auto")}>{trailing}</div>}
    </div>
  );
}
