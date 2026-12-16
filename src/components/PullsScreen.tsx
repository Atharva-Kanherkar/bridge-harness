import { useMemo, useState } from "react";
import { FolderGit2, RefreshCw } from "lucide-react";
import { APP_GLYPHS, appById } from "../apps/registry";
import { useAttributionSettings } from "../attributionSettings";
import { friendlyError } from "../errors";
import type { Project, Workspace } from "../types";
import { AppScreen } from "./AppScreen";
import { GitHubPane } from "./GitHubPane";
import { AppToolbar, ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Button } from "@/components/ui/button";
import { FilterMenu } from "@/components/ui/filter-menu";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { Tip } from "@/components/ui/tooltip";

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
  if (!current) return <AppScreen app="pulls">
    <PaneState icon={FolderGit2} title="Add a project with a GitHub remote" action={<Button onClick={onAddProject}>Add a project</Button>}>
      Pulls shows pull requests and issues for the projects Bridge knows about. None has a folder yet.
    </PaneState>
  </AppScreen>;

  const choose = (workspaceId: string) => {
    setChosen(workspaceId);
    remember(workspaceId);
  };

  // Keyed on the workspace: a switch must not carry one repository's selection,
  // filters or detail into another's.
  return <GitHubPane
    key={current.workspace.id}
    layout="page"
    workspaceId={current.workspace.id}
    workspaceBranch={current.workspace.branch ?? null}
    onJumpToFile={(path, line, headBranch) => onJumpToFile(current.workspace.id, path, line, headBranch)}
    toolbar={refresh => <AppToolbar icon={APP_GLYPHS.pulls} name={appById("pulls").name}>
      {attribution.error && <Tip label={friendlyError(attribution.error, "Couldn't save the AI attribution setting.")}><span role="alert" className="max-w-44 truncate text-meta text-destructive">Attribution setting not saved</span></Tip>}
      <FilterMenu label="Repository" tone="ghost" icon={FolderGit2} value={current.workspace.id} onChange={choose} width={280}
        options={repos.map(repo => ({ value: repo.workspace.id, label: repo.label }))} />
      <ToolbarSeparator />
      {/* Stays pressable while a read is in flight: a second press restarts it. */}
      <Button variant="ghost" size="icon" onClick={refresh.run} aria-busy={refresh.busy || undefined} aria-label="Refresh GitHub" tooltip="Refresh"><RefreshCw aria-hidden="true" /></Button>
      <MoreMenu label="More for Pulls" width={280} actions={[
        { label: "Hide AI attribution", hint: "Models never add Co-authored-by or harness mentions to commits or PR text", checked: attribution.hide, disabled: !attribution.loaded || attribution.saving, onSelect: () => attribution.setHide(!attribution.hide) },
      ]} />
    </AppToolbar>}
  />;
}
