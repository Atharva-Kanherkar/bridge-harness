import { useMemo, useState } from "react";
import { Check, ChevronDown, FolderGit2 } from "lucide-react";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { cn } from "@/lib/utils";
import { GitHubPane } from "./GitHubPane";
import { Switch } from "./settings/kit";
import { useAttributionSettings } from "../attributionSettings";
import { friendlyError } from "../errors";
import type { Project, Workspace } from "../types";
import { Tip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";

// GitHub as a place of its own. The dock pane only exists inside a chat, so
// with no chat open there was no way to look at a pull request. Pulls hosts
// the same pane at full width, for any project Bridge knows about, and needs
// no session: every GitHub read is keyed on the workspace alone.

// The stored key keeps the old name: people who already chose a repository
// must not lose that choice because the screen was renamed.
export const PULLS_REPO_KEY = "bridge.gitplace.workspace";

export type PullsRepo = { workspace: Workspace; label: string };

/// One entry per project: its task worktrees share a remote, so listing each
/// of them would show the same repository several times. The newest worktree
/// stands for the project. Workspaces with no folder have nothing to read.
export function pullsRepos(workspaces: Workspace[], projects: Project[]): PullsRepo[] {
  const byKey = new Map<string, Workspace>();
  for (const workspace of workspaces) {
    if (!workspace.path) continue;
    const key = workspace.projectId ?? workspace.id;
    const held = byKey.get(key);
    if (!held || Date.parse(workspace.createdAt) > Date.parse(held.createdAt)) byKey.set(key, workspace);
  }
  return [...byKey.values()]
    .map(workspace => ({ workspace, label: projects.find(project => project.id === workspace.projectId)?.name ?? workspace.title }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function readRemembered(): string | null {
  try { return window.localStorage.getItem(PULLS_REPO_KEY); } catch { return null; }
}

function remember(workspaceId: string) {
  try { window.localStorage.setItem(PULLS_REPO_KEY, workspaceId); } catch { /* private mode: not remembered */ }
}

export function PullsScreen({ workspaces, projects, onJumpToFile, onAddProject }: {
  workspaces: Workspace[];
  projects: Project[];
  /** A review comment's file lives in a worktree, so opening it needs a chat
   *  in that workspace; the host finds or starts one. */
  onJumpToFile: (workspaceId: string, path: string, line: number | undefined, headBranch: string) => void;
  onAddProject: () => void;
}) {
  const repos = useMemo(() => pullsRepos(workspaces, projects), [workspaces, projects]);
  const [chosen, setChosen] = useState<string | null>(readRemembered);
  const attribution = useAttributionSettings();
  const current = repos.find(repo => repo.workspace.id === chosen)
    ?? repos.find(repo => repo.workspace.projectId && repo.workspace.projectId === workspaces.find(workspace => workspace.id === chosen)?.projectId)
    ?? repos[0];
  const menu = useMenuPanel<HTMLButtonElement>({ width: 280, height: Math.min(320, 12 + repos.length * 32) });

  if (!current) {
    return <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
      <span className="grid size-12 place-items-center rounded-card border border-border bg-card text-muted-foreground shadow-xs"><FolderGit2 size={19} strokeWidth={1.6} aria-hidden="true" /></span>
      <h2 className="mt-2 font-display text-message font-semibold text-foreground">Add a project with a GitHub remote</h2>
      <p className="max-w-sm text-ui text-muted-foreground">Pulls shows pull requests and issues for the projects Bridge knows about. None has a folder yet.</p>
      <Button variant="default" size="sm" className="mt-2" onClick={onAddProject}>Add a project</Button>
    </div>;
  }

  const choose = (workspaceId: string) => {
    setChosen(workspaceId);
    remember(workspaceId);
    menu.close();
  };

  return <div data-pulls className="flex h-full min-h-0 flex-col">
    <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 @min-[540px]/main:px-5">
      <div className="flex min-w-0 items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-card text-foreground shadow-xs">
          <FolderGit2 size={15} strokeWidth={1.7} aria-hidden="true" />
        </span>
        <Button variant="quiet" size="lg" className="-ml-1 min-w-0"
          ref={menu.triggerRef}
          onClick={menu.toggle}
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={`Repository: ${current.label}`}
        >
          <span className="min-w-0">
            <span className="block text-caption font-medium leading-none text-muted-foreground">Repository</span>
            <span className="mt-1 block truncate font-display text-message font-semibold leading-none text-foreground">{current.label}</span>
          </span>
          <ChevronDown size={14} className={cn("mt-3 shrink-0 text-muted-foreground transition-transform", menu.open && "rotate-180")} aria-hidden="true" />
        </Button>
      </div>
      <Tip label="When on, models never add Co-authored-by or harness mentions to commits or PR text"><label className="ml-auto flex shrink-0 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-card px-2.5 py-1.5 shadow-xs">
        <span className="text-meta text-muted-foreground">Hide AI attribution</span>
        <Switch
          label="Hide AI attribution"
          checked={attribution.hide}
          onChange={attribution.setHide}
          disabled={!attribution.loaded || attribution.saving}
        />
      </label></Tip>
      {attribution.error && <Tip label={friendlyError(attribution.error, "Couldn't save the AI attribution setting.")}><span role="alert" className="max-w-44 truncate text-meta text-destructive">Not saved</span></Tip>}
    </div>
    <MenuPanel controller={menu} label="Repositories">
      {repos.map(repo => <MenuItem
        key={repo.workspace.id}
        role="menuitemradio"
        checked={repo.workspace.id === current.workspace.id}
        label={repo.label}
        trailing={repo.workspace.id === current.workspace.id ? <Check size={13} aria-hidden="true" /> : undefined}
        onClick={() => choose(repo.workspace.id)}
      />)}
    </MenuPanel>
    <div className="min-h-0 flex-1">
      {/* Keyed on the workspace: a switch must not carry one repository's
          selection, filters or detail into another's. */}
      <GitHubPane
        key={current.workspace.id}
        layout="page"
        workspaceId={current.workspace.id}
        workspaceBranch={current.workspace.branch ?? null}
        onJumpToFile={(path, line, headBranch) => onJumpToFile(current.workspace.id, path, line, headBranch)}
      />
    </div>
  </div>;
}
