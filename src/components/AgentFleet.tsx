import { useState } from "react";
import { FolderGit2, History } from "lucide-react";
import type { Workspace } from "../types";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { TerminalHistoryRail } from "./TerminalHistoryRail";
import { useResetOnChange } from "../useResetOnChange";
import { chordLabel } from "../keymap";
import { APP_GLYPHS } from "../apps/registry";
import { AppScreen } from "./AppScreen";
import { ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Button } from "@/components/ui/button";
import { FilterMenu } from "@/components/ui/filter-menu";
import { PaneState } from "@/components/ui/pane";
import { Tip } from "@/components/ui/tooltip";

const SELECTION_KEY = "bridge.agent-fleet.workspace";
const HISTORY_KEY = "bridge.agent-fleet.history";

/** A terminal another surface asked to show; a new nonce asks again. */
export type FleetFocus = { workspaceId: string; terminalId: string; nonce: number };

/** The Terminals app. The view, its storage keys and this component keep the
 *  name the screen had before. */
export function AgentFleet({ workspaces, initialWorkspaceId, focus, historyToggleRequest, chatTitle, onOpenChat, onOpenProjects, onError }: {
  workspaces: Workspace[];
  initialWorkspaceId?: string | null;
  focus?: FleetFocus | null;
  /** ⌘B: each new value shows or hides the history rail. */
  historyToggleRequest?: number;
  chatTitle?: (chatId: string) => string | undefined;
  onOpenChat?: (chatId: string) => void;
  onOpenProjects: () => void;
  onError: (message: string) => void;
}) {
  const [selected, setSelected] = useState(() => focus?.workspaceId ?? localStorage.getItem(SELECTION_KEY) ?? initialWorkspaceId ?? "");
  // The terminal to show: one another surface asked for, or a history row.
  // Both draw their nonce from this one counter, so they never collide.
  const [request, setRequest] = useState<FleetFocus | null>(() => focus ? { ...focus, nonce: 1 } : null);
  const show = (workspaceId: string, terminalId: string) => {
    setSelected(workspaceId);
    setRequest(current => ({ workspaceId, terminalId, nonce: (current?.nonce ?? 0) + 1 }));
  };
  // Showing a terminal means showing its workspace first.
  useResetOnChange([focus?.nonce], () => { if (focus) show(focus.workspaceId, focus.terminalId); });
  const [historyShown, setHistoryShown] = useState(() => localStorage.getItem(HISTORY_KEY) !== "hidden");
  const showHistory = (shown: boolean) => { localStorage.setItem(HISTORY_KEY, shown ? "shown" : "hidden"); setHistoryShown(shown); };
  useResetOnChange([historyToggleRequest], () => { if (historyToggleRequest) showHistory(!historyShown); });
  const available = workspaces;
  const workspace = available.find(w => w.id === selected) ?? available.find(w => w.id === initialWorkspaceId) ?? available[0];
  const pickWorkspace = (next: string) => { setSelected(next); localStorage.setItem(SELECTION_KEY, next); };
  return <AppScreen app="terminals" fill actions={workspace && <>
    <Tip label={historyShown ? "Hide past coding agent sessions" : "Show past coding agent sessions"} shortcut={chordLabel("toggle-sidebar")}>
      <Button variant={historyShown ? "secondary" : "ghost"} aria-pressed={historyShown} onClick={() => showHistory(!historyShown)}><History aria-hidden="true" />History</Button>
    </Tip>
    <ToolbarSeparator />
    <FilterMenu label="Project" tone="ghost" icon={FolderGit2} value={workspace.id} onChange={pickWorkspace} width={280}
      options={available.map(w => ({ value: w.id, label: w.title }))} />
  </>}>
    {historyShown && workspace && <TerminalHistoryRail workspaces={available} currentWorkspaceId={workspace.id} chatTitle={chatTitle}
      onHide={() => showHistory(false)}
      onOpen={record => { localStorage.setItem(SELECTION_KEY, record.workspaceId); show(record.workspaceId, record.terminalId); }} />}
    <div className="flex min-w-0 flex-1 flex-col">
      {workspace
        ? <TerminalWorkspace key={workspace.id} workspaceId={workspace.id} name={workspace.title} branch={workspace.branch ?? ""} onError={onError}
          focusRequest={request && request.workspaceId === workspace.id ? { terminalId: request.terminalId, nonce: request.nonce } : null}
          chatTitle={chatTitle} onOpenChat={onOpenChat} />
        : <PaneState icon={APP_GLYPHS.terminals} title="Connect a project to get started" action={<Button onClick={onOpenProjects}>Open Projects</Button>}>
          Terminals opens shells and coding agents in the checkout you choose.
        </PaneState>}
    </div>
  </AppScreen>;
}
