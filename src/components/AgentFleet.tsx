import { useState } from "react";
import { FolderGit2, GitBranch, PanelLeft } from "lucide-react";
import type { Workspace } from "../types";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { TerminalHistoryRail } from "./TerminalHistoryRail";
import { useResetOnChange } from "../useResetOnChange";
import { chordLabel } from "../keymap";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { Tip } from "@/components/ui/tooltip";

const SELECTION_KEY = "bridge.agent-fleet.workspace";
const HISTORY_KEY = "bridge.agent-fleet.history";
/** A terminal another surface asked to show; a new nonce asks again. */
export type FleetFocus = { workspaceId: string; terminalId: string; nonce: number };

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
  return <main className="flex min-h-0 flex-1 overflow-hidden bg-background" aria-label="Agent Fleet">
    {historyShown && workspace && <TerminalHistoryRail workspaces={available} currentWorkspaceId={workspace.id} chatTitle={chatTitle}
      onHide={() => showHistory(false)}
      onOpen={record => { localStorage.setItem(SELECTION_KEY, record.workspaceId); show(record.workspaceId, record.terminalId); }} />}
    <div className="flex min-w-0 flex-1 flex-col">
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3">
      <Tip label={historyShown ? "Hide agent history" : "Show agent history"} shortcut={chordLabel("toggle-sidebar")}>
        <Button variant="quiet" size="icon-xs" aria-label="Agent history" aria-pressed={historyShown} onClick={() => showHistory(!historyShown)}><PanelLeft /></Button>
      </Tip>
      <FolderGit2 size={15} className="text-muted-foreground" aria-hidden="true" />
      <SelectField
        label="Agent Fleet workspace"
        value={workspace?.id ?? ""}
        placeholder="No workspace connected"
        options={available.map(w => ({ value: w.id, label: w.title }))}
        onChange={next => { setSelected(next); localStorage.setItem(SELECTION_KEY, next); }}
        className="max-w-full min-w-0 flex-1"
      />
      {workspace && <span className="flex items-center gap-1.5 font-mono text-caption text-muted-foreground"><GitBranch size={12} />{workspace.branch}</span>}
    </div>
    {workspace ? <TerminalWorkspace key={workspace.id} workspaceId={workspace.id} branch={workspace.branch ?? ""} onError={onError}
      focusRequest={request && request.workspaceId === workspace.id ? { terminalId: request.terminalId, nonce: request.nonce } : null}
      chatTitle={chatTitle} onOpenChat={onOpenChat} /> : <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"><h2 className="font-display text-xl">Connect a workspace to get started</h2><p className="max-w-sm text-sm text-muted-foreground">Agent Fleet opens your terminals and agent CLIs in the checkout you choose.</p><Button variant="outline" size="xs" onClick={onOpenProjects}>Open Projects</Button></div>}
    </div>
  </main>;
}
