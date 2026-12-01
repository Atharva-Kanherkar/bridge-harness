import { Bot, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import { agentModelLabel, type AgentShortcutCandidate } from "../agentMention";
import type { AgentDefinition } from "../types";

// The scope shown before anything starts. It is static on purpose, so it is true in
// every chat. Implementation workers get the whole project (`**`) in their own
// worktree, and the policy engine asks first unless the chat has full access
// (see `policy.rs` and `policy_coordinator.rs`); every other role is read only.
export const IMPLEMENTATION_SCOPE = "Writes across the whole project, in its own worktree. Asks you first unless this chat has full access.";
export const READ_ONLY_SCOPE = "Read only";

export function workerScopeLine(role: AgentDefinition["role"]): string {
  return role === "implementation" ? IMPLEMENTATION_SCOPE : READ_ONLY_SCOPE;
}

/**
 * "Start a worker": lists the agents `#agent` can reach and puts the chosen one's tag in
 * the composer. It never sends; the person does that. Renders nothing with no candidates,
 * as the `#` popover stays closed then.
 */
export function StartWorkerMenu({ candidates, onPick, variant = "quiet", className }: {
  candidates: AgentShortcutCandidate[];
  onPick: (candidate: AgentShortcutCandidate) => void;
  variant?: "quiet" | "outline";
  className?: string;
}) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 340, height: 420 });
  if (candidates.length === 0) return null;
  return <>
    <Button
      variant={variant}
      size="xs"
      ref={menu.triggerRef}
      aria-haspopup="menu"
      aria-expanded={menu.open}
      onClick={menu.toggle}
      className={className}
    >
      <Bot size={13} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">Start a worker</span>
      <ChevronDown size={10} className="shrink-0 opacity-60" aria-hidden="true" />
    </Button>
    <MenuPanel controller={menu} label="Start a worker">
      {candidates.map(candidate => {
        const { agent } = candidate;
        return <MenuItem
          key={agent.id ?? `${agent.name}:${agent.role}`}
          label={agent.name}
          leading={<Bot size={13} className="mt-0.5 shrink-0" aria-hidden="true" />}
          description={<>
            <span className="block">{agent.role} · {agent.harness} / {agentModelLabel(agent)}</span>
            <span className="block" data-worker-scope>{workerScopeLine(agent.role)}</span>
          </>}
          onClick={() => { onPick(candidate); menu.close(); }}
        />;
      })}
    </MenuPanel>
  </>;
}
