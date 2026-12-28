// What an incognito chat keeps, in words. Pure, so the phone shares it.

import { harnessLabel } from "./utils";

/** Harnesses Bridge launches in their own keep-nothing mode. Any other harness
 *  may still keep its own transcript of the chat. */
const KEEPS_NOTHING = new Set(["claude", "codex", "opencode", "pi"]);

export function harnessKeepsNothing(harness: string): boolean {
  return KEEPS_NOTHING.has(harness);
}

/** What the harness itself keeps of an incognito chat. */
export function harnessKeepsLine(harness: string): string {
  const name = harnessLabel(harness);
  return harnessKeepsNothing(harness)
    ? `${name} saves no session.`
    : `${name} may save a transcript.`;
}

export const INCOGNITO_TEXT = {
  title: "Incognito chat",
  intro: "Bridge deletes this chat when you end it or quit the app. It stays out of search and memory.",
  notice: "Bridge deletes this chat when you end it or quit.",
  leave: "Leave incognito",
  end: "End chat",
  endAndErase: "End and erase",
} as const;
