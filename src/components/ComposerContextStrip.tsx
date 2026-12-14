import type { ReactNode } from "react";
import { Bot, Check, ChevronDown, FolderGit2, GitBranch, GitFork, Plus, Sparkles } from "lucide-react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import type { AgentDefinition, Workspace, WorkspaceSessionKind } from "../types";
import { SESSION_MODES, chatRunModeDescription } from "./SessionModeToggle";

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
  /** Adds a folder from the repository menu, once the hero's project list is gone. */
  onAddProject?: () => void;
  onRequestBranches: () => void;
  onSelectBranch: (branch: string) => void;
  onToggleWorktree: () => void;
  /** Who runs a new chat: Orchestrator or Direct. With `onSelectAgent`, one
   *  "runs as" chip offers both modes and the agents. */
  sessionKind?: WorkspaceSessionKind;
  onSelectSessionKind?: (kind: WorkspaceSessionKind) => void;
  /** Blocks the mode choices (Orchestrator, Direct, Auto), e.g. with no agent installed. */
  runModeDisabled?: boolean;
  /** Enabled worker agents a new chat can start with. */
  agents?: AgentDefinition[];
  agent?: AgentDefinition | null;
  onSelectAgent?: (agent: AgentDefinition | null) => void;
  /** Opens the Agents page to create one. */
  onCreateAgent?: () => void;
  /** Auto mode, a toggle chip after "runs as". Absent where Auto is not offered. */
  autoMode?: boolean;
  onToggleAutoMode?: () => void;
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
  onAddProject,
  onRequestBranches,
  onSelectBranch,
  onToggleWorktree,
  agents = [],
  agent = null,
  sessionKind = "orchestrator",
  onSelectSessionKind,
  runModeDisabled = false,
  onSelectAgent,
  onCreateAgent,
  autoMode = false,
  onToggleAutoMode,
  trailing,
}: ComposerContextStripProps) {
  const repoMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const branchMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const runsAsMenu = useMenuPanel<HTMLButtonElement>({ width: 300, height: 320 });
  const worktreeMenu = useMenuPanel<HTMLButtonElement>({ width: 280, height: 260 });
  const worktreeAvailable = !!workspace?.projectId;
  const branchAvailable = worktreeAvailable && !worktree;
  const displayedBranch = currentBranch || workspace?.branch || "No branch";
  const runsAsMode = SESSION_MODES.find(mode => mode.id === sessionKind) ?? SESSION_MODES[0];
  const runsAsLabel = agent?.name ?? runsAsMode.label;
  const RunsAsIcon = agent ? Bot : runsAsMode.icon;
  const checkMark = <Check className="size-3.5 shrink-0" aria-hidden="true" />;

  return (
    // Buttons do not shrink by default, so in a narrow column (the dock open
    // beside the chat) the chips ran past the composer and drew over the
    // pane next to it. The named chips shrink and truncate instead.
    <div className="@container/composer-context flex min-h-7 min-w-0 items-center gap-1.5 text-muted-foreground" aria-label="Chat context">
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
        <FolderGit2 aria-hidden="true" />
        <span className="min-w-0 truncate">{workspace?.title ?? "No project"}</span>
        <ChevronDown aria-hidden="true" />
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
        {!locked && onAddProject && <>
          <MenuSeparator />
          <MenuItem label="Add project…" leading={<Plus size={13} aria-hidden="true" />} onClick={() => { repoMenu.close(); onAddProject(); }} />
        </>}
      </MenuPanel>

      {/* A folder that is not a Git repository has no branch to show. */}
      {worktreeAvailable && <>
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
        <GitBranch aria-hidden="true" />
        <span className="min-w-0 truncate">{displayedBranch}</span>
        <ChevronDown aria-hidden="true" />
      </Button>
      <MenuPanel controller={branchMenu} label="Branch">
        {locked || !branchAvailable ? <>
          <MenuItem label={displayedBranch} role="menuitemradio" checked disabled onClick={() => {}} leading={<GitBranch size={13} aria-hidden="true" />} />
          <ContextHelp
            text={locked ? "This chat keeps its current checkout. Branch switching requires the chats and terminal using that checkout to be stopped." : "This chat uses its own isolated worktree. The project checkout is unchanged."}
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
      </>}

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
        <GitFork aria-hidden="true" />
        {/* A narrow strip keeps a short label rather than a bare icon. */}
        <span className="@xl/composer-context:hidden">{worktree ? "Worktree" : "On branch"}</span>
        <span className="hidden @xl/composer-context:inline">{worktree ? "Isolated worktree" : "Work on branch"}</span>
        <ChevronDown aria-hidden="true" />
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
          ref={runsAsMenu.triggerRef}
          aria-label={`Runs as: ${runsAsLabel}`}
          aria-haspopup="menu"
          aria-expanded={runsAsMenu.open}
          tooltip={runsAsMenu.open ? undefined : agent ? `Runs as ${agent.name}` : runsAsMode.description}
          onClick={runsAsMenu.toggle}
          className="min-w-0 max-w-[12rem] shrink"
        >
          <RunsAsIcon aria-hidden="true" />
          <span className="min-w-0 truncate">{runsAsLabel}</span>
          <ChevronDown aria-hidden="true" />
        </Button>
        <MenuPanel controller={runsAsMenu} label="Runs as">
          {onSelectSessionKind && <>
            {SESSION_MODES.map(mode => {
              const Icon = mode.icon;
              const checked = !agent && sessionKind === mode.id;
              return <RowButton
                key={mode.id}
                size="bare"
                role="menuitemradio"
                aria-checked={checked}
                tabIndex={-1}
                disabled={locked || runModeDisabled}
                onClick={() => { onSelectSessionKind(mode.id); runsAsMenu.close(); }}
              >
                <span className="flex min-w-0 flex-1 items-start gap-2 px-2 py-1.5">
                  <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span>{mode.label}</span>
                    <span className="text-caption text-muted-foreground">{mode.description}</span>
                  </span>
                  {checked && checkMark}
                </span>
              </RowButton>;
            })}
            <MenuSeparator />
          </>}
          {agents.map(item => <MenuItem
            key={item.id ?? item.name}
            label={item.name}
            role="menuitemradio"
            checked={item.id === agent?.id}
            disabled={locked}
            leading={<Bot className="size-3.5" aria-hidden="true" />}
            trailing={item.id === agent?.id ? checkMark : undefined}
            onClick={() => { onSelectAgent(item); runsAsMenu.close(); }}
          />)}
          {/* Without the mode choices, "No agent" is the way back from an agent. */}
          {!onSelectSessionKind && <MenuItem
            label="No agent"
            role="menuitemradio"
            checked={!agent}
            leading={<Bot className="size-3.5" aria-hidden="true" />}
            onClick={() => { onSelectAgent(null); runsAsMenu.close(); }}
          />}
          {agents.length === 0 && <p className="px-2 py-1.5 text-caption text-muted-foreground">No agents are enabled yet.</p>}
          {onCreateAgent && <MenuItem label="New agent…" leading={<Plus className="size-3.5" aria-hidden="true" />} onClick={() => { runsAsMenu.close(); onCreateAgent(); }} />}
        </MenuPanel>
      </>}
      {onToggleAutoMode && <Button
        variant="quiet"
        size="xs"
        aria-pressed={autoMode}
        disabled={locked || runModeDisabled}
        tooltip={chatRunModeDescription("auto")}
        onClick={onToggleAutoMode}
        data-auto-mode={autoMode ? "auto" : "normal"}
      >
        <Sparkles aria-hidden="true" />
        Auto
      </Button>}
      {trailing && <div className="ml-auto hidden shrink-0 items-center pl-2 @xl/composer-context:flex">{trailing}</div>}
    </div>
  );
}
