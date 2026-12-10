import { useState } from "react";
import { FolderGit2, GitBranch } from "lucide-react";
import type { Workspace } from "../types";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { useResetOnChange } from "../useResetOnChange";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";

const SELECTION_KEY = "bridge.agent-fleet.workspace";
/** A terminal another surface asked to show; a new nonce asks again. */
export type FleetFocus = { workspaceId: string; terminalId: string; nonce: number };

export function AgentFleet({ workspaces, initialWorkspaceId, focus, chatTitle, onOpenChat, onOpenProjects, onError }: {
  workspaces: Workspace[];
  initialWorkspaceId?: string | null;
  focus?: FleetFocus | null;
  chatTitle?: (chatId: string) => string | undefined;
  onOpenChat?: (chatId: string) => void;
  onOpenProjects: () => void;
  onError: (message: string) => void;
}) {
  const [selected, setSelected] = useState(() => focus?.workspaceId ?? localStorage.getItem(SELECTION_KEY) ?? initialWorkspaceId ?? "");
  // Showing a terminal means showing its workspace first.
  useResetOnChange([focus?.nonce], () => { if (focus) setSelected(focus.workspaceId); });
  const available = workspaces;
  const workspace = available.find(w => w.id === selected) ?? available.find(w => w.id === initialWorkspaceId) ?? available[0];
  return <main className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background" aria-label="Agent Fleet">
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-4 py-3">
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
      focusRequest={focus && focus.workspaceId === workspace.id ? { terminalId: focus.terminalId, nonce: focus.nonce } : null}
      chatTitle={chatTitle} onOpenChat={onOpenChat} /> : <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"><h2 className="font-display text-xl">Connect a workspace to get started</h2><p className="max-w-sm text-sm text-muted-foreground">Agent Fleet opens your terminals and agent CLIs in the checkout you choose.</p><Button variant="outline" size="xs" onClick={onOpenProjects}>Open Projects</Button></div>}
  </main>;
}
