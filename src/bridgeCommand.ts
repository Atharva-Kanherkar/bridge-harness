// `/bridge` in other agents: what the desktop app reports about it, and when
// Bridge asks to add it.

import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { handoffLabel } from "./handoff";
import type { ContinuedHarness } from "./launch";

export type BridgeCommandAgent = { id: ContinuedHarness } & (
  | { state: "missing" | "outdated" | "installed" }
  | { state: "blocked"; reason: string }
);

export type BridgeCommandOverview = {
  on: boolean;
  ask: boolean;
  agents: BridgeCommandAgent[];
  /** Why it cannot be added from here, such as an app outside Applications. */
  unavailable: string | null;
};

/** What a person types in `agent`. Codex keeps `/` for its own commands. */
export const bridgeCommandFor = (agent: ContinuedHarness): string => (agent === "codex" ? "$bridge" : "/bridge");

/** "Claude Code", "Claude Code and Codex", "Claude Code, Codex and OpenCode". */
export function agentNames(agents: readonly BridgeCommandAgent[]): string {
  const names = agents.map(agent => handoffLabel(agent.id));
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The agents a yes can work for: nothing of the person's is in the way. */
export const canAdd = (agents: readonly BridgeCommandAgent[]): BridgeCommandAgent[] => agents.filter(agent => agent.state !== "blocked");

/** Whether a question now would cover another one, or catch a key meant for a message. */
function isOccupied(): boolean {
  // The usage panel is in the page all the time, hidden until it opens.
  const layers = document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]');
  if ([...layers].some(layer => getComputedStyle(layer).visibility !== "hidden")) return true;
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return field.value !== "";
  return field instanceof HTMLElement && field.isContentEditable && !!field.textContent?.trim();
}

/**
 * The question, once. Each time `ready` turns true Bridge checks again, since
 * Settings may have answered it by then. When the screen is taken it waits for
 * the next time. `overview` stays set after a yes, to show the answer, until `close`.
 */
export function useBridgeCommandQuestion(ready: boolean): { overview: BridgeCommandOverview | undefined; close: () => void } {
  const [overview, setOverview] = useState<BridgeCommandOverview>();
  const asked = useRef(false);
  useEffect(() => {
    if (!ready || asked.current) return;
    let live = true;
    bridgeApi.bridgeCommandStatus().then(
      status => {
        if (!live || !status?.ask || isOccupied()) return;
        asked.current = true;
        setOverview(status);
      },
      error => console.warn("Bridge couldn't read the /bridge command", error),
    );
    return () => { live = false; };
  }, [ready]);
  const close = useCallback(() => setOverview(undefined), []);
  return { overview, close };
}
